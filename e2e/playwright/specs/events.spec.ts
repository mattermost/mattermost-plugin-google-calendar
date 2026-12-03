// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {expect, test} from '@mattermost/playwright-lib';

import {fakeGoogle} from '../lib/fake_google';
import {googleProfile, requireGoogle, seedConnectedGoogleUser} from '../lib/google/auth';
import {cleanupEvents, dateIn, eventSummary, waitForEvent} from '../lib/google/events';
import {googleMode} from '../lib/google/mode';
import {resetConnections} from '../lib/kv';
import {ensureGcalPlugin} from '../lib/plugin';
import {createTeammate, pluginDisplayName, setClockDisplay} from '../lib/users';
import {saveClockDisplay} from '../pages/clock_display_settings';
import {CreateEventModal} from '../pages/create_event_modal';
import {GcalBotDM} from '../pages/gcal_bot_dm';

// On the fake, a calendar time zone other than the server's (UTC), so the specs see which zone the
// plugin sends. On real Google, the owner account's own calendar time zone.
const FAKE_CALENDAR_TIME_ZONE = 'Europe/Belgrade';

let runId: string;
let calendarTimeZone: string;

test.beforeEach(async ({pw}) => {
    runId = await pw.random.id();
    await resetConnections();
    if (googleMode() === 'fake') {
        await fakeGoogle.configure({timeZones: {owner: FAKE_CALENDAR_TIME_ZONE}});
        await fakeGoogle.clearRequests();
    }
    calendarTimeZone = (await googleProfile(requireGoogle('owner').owner)).timeZone;
});

test.afterEach(async () => {
    await cleanupEvents();
    if (googleMode() === 'fake') {
        await fakeGoogle.configure({timeZones: {owner: 'UTC'}});
    }
});

/**
 * @objective Verify that a connected user opens the create-event dialog from the channel menu and with /gcal event create, and that Create stays disabled until the subject, date and start time are set
 *
 * @precondition
 * The user's Google connection is seeded directly into the plugin KV store
 */
test('opens the create-event dialog from the channel menu and the slash command, with Create disabled until the form is valid', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner} = requireGoogle('owner');

    // # Seed a connected user and open the dialog from the channel menu
    const {adminClient, user, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    await seedConnectedGoogleUser(user, owner);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.openFromChannelMenu();

    // * Verify Create is disabled on the empty form
    await expect(modal.createButton).toBeDisabled();

    // # Fill in the subject and date only
    await modal.subjectInput.fill(eventSummary(runId, 'Incomplete'));
    await modal.chooseDate(dateIn(calendarTimeZone, 1));

    // * Verify Create is still disabled without a start time
    await expect(modal.createButton).toBeDisabled();

    // # Choose a start time
    await modal.chooseStartTime('10:00 AM');

    // * Verify the times show in the default 12-hour clock, the end time defaults to 30 minutes later and Create is enabled
    await expect(modal.endTimeInput).toHaveText('10:30 AM');
    await expect(modal.createButton).toBeEnabled();

    // # Close the dialog and open it with the slash command
    await channelsPage.page.keyboard.press('Escape');
    await expect(modal.container).toBeHidden();
    await modal.openFromCommand();

    // * Verify the dialog opens with an empty form
    await expect(modal.subjectInput).toHaveValue('');
    await expect(modal.createButton).toBeDisabled();
});

/**
 * @objective Verify that the create-event dialog's time pickers follow the user's Clock Display setting: 12-hour by default and 24-hour once the user picks it
 *
 * @precondition
 * The user's Google connection is seeded directly into the plugin KV store
 */
test('lists start and end times in the clock display the user picked', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner} = requireGoogle('owner');

    // # Seed a connected user on the default 12-hour clock and open the dialog for tomorrow
    const {adminClient, user, userClient, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    await seedConnectedGoogleUser(user, owner);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.openFromCommand();
    await modal.chooseDate(dateIn(calendarTimeZone, 1));

    // # Open the start time picker
    await modal.startTimeInput.click();

    // * Verify the options are 12-hour
    await expect(modal.timeOption('12:00 AM')).toBeAttached();
    await expect(modal.timeOption('2:00 PM')).toBeAttached();
    await expect(modal.timeOption('14:00')).toHaveCount(0);

    // # Switch the user to the 24-hour clock and reopen the dialog
    await setClockDisplay(userClient, user.id, true);
    await channelsPage.page.reload();
    await channelsPage.toBeVisible();
    await modal.openFromCommand();
    await modal.chooseDate(dateIn(calendarTimeZone, 1));

    // # Open the start time picker
    await modal.startTimeInput.click();

    // * Verify the options are 24-hour
    await expect(modal.timeOption('00:00')).toBeAttached();
    await expect(modal.timeOption('14:00')).toBeAttached();
    await expect(modal.timeOption('2:00 PM')).toHaveCount(0);

    // # Choose 14:00
    await modal.timeOption('14:00').click();

    // * Verify the start and end times show in the 24-hour clock
    await expect(modal.startTimeInput).toHaveText('14:00');
    await expect(modal.endTimeInput).toHaveText('14:30');
});

// From QA-AI plan 97ea772773f601a6dbe930a7eea1d37ced132223, case 10
/**
 * @objective Verify that saving a new Clock Display in Settings relabels the create-event time pickers without a page reload, both to the 24-hour clock and back to the 12-hour clock
 *
 * @precondition
 * The user's Google connection is seeded directly into the plugin KV store, and the user has no saved Clock Display preference
 */
test('relabels the time pickers when the user saves a new Clock Display in Settings, without a reload', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner} = requireGoogle('owner');

    // # Seed a connected user on the default 12-hour clock and log in
    const {adminClient, user, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    await seedConnectedGoogleUser(user, owner);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    const date = dateIn(calendarTimeZone, 1);

    // # Mark the page, so a reload would clear the mark
    await channelsPage.page.evaluate(() => {
        (window as any).gcalNotReloaded = true;
    });

    // # Choose the 24-hour clock in Settings > Display > Clock Display
    await saveClockDisplay(channelsPage, '24-hour');

    // # Open the dialog for tomorrow and open the start time list
    await modal.openFromCommand();
    await modal.chooseDate(date);
    await modal.startTimeInput.click();

    // * Verify the options are 24-hour
    await expect(modal.timeOption('00:00')).toBeAttached();
    await expect(modal.timeOption('23:30')).toBeAttached();
    await expect(modal.timeOption('4:00 PM')).toHaveCount(0);

    // # Choose 16:00
    await modal.timeOption('16:00').click();

    // * Verify the start and end times show in the 24-hour clock
    await expect(modal.startTimeInput).toHaveText('16:00');
    await expect(modal.endTimeInput).toHaveText('16:30');

    // # Close the dialog and choose the 12-hour clock in Settings
    await channelsPage.page.keyboard.press('Escape');
    await expect(modal.container).toBeHidden();
    await saveClockDisplay(channelsPage, '12-hour');

    // # Open the dialog for tomorrow and open the start time list
    await modal.openFromCommand();
    await modal.chooseDate(date);
    await modal.startTimeInput.click();

    // * Verify the options are 12-hour again
    await expect(modal.timeOption('12:00 AM')).toBeAttached();
    await expect(modal.timeOption('11:30 PM')).toBeAttached();
    await expect(modal.timeOption('16:00')).toHaveCount(0);

    // * Verify the page was not reloaded
    expect(await channelsPage.page.evaluate(() => (window as any).gcalNotReloaded)).toBe(true);
});

// From QA-AI plan 97ea772773f601a6dbe930a7eea1d37ced132223, case 11 (first switch), with case 8's check of the created event
/**
 * @objective Verify that a Clock Display change arriving while the create-event dialog is open relabels the chosen times without losing them, and that the event is created at the chosen time
 *
 * @precondition
 * The user's Google connection is seeded directly into the plugin KV store. The Clock Display change is saved through the API, as from another session, and reaches the open page over the websocket
 */
test('keeps the chosen times when Clock Display changes while the dialog is open, and creates the event at them', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner} = requireGoogle('owner');

    // # Seed a connected user on the default 12-hour clock, open the dialog and fill in an event for tomorrow
    const {adminClient, user, userClient, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    await seedConnectedGoogleUser(user, owner);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.openFromCommand();
    const summary = eventSummary(runId, 'Clock change');
    const date = dateIn(calendarTimeZone, 1);
    await modal.subjectInput.fill(summary);
    await modal.chooseDate(date);

    // # Open the start time list
    await modal.startTimeInput.click();

    // * Verify it offers 2:00 PM in the 12-hour clock
    await expect(modal.timeOption('2:00 PM')).toBeVisible();

    // # Choose 2:00 PM
    await modal.timeOption('2:00 PM').click();

    // * Verify the end time defaults to 2:30 PM
    await expect(modal.startTimeInput).toHaveText('2:00 PM');
    await expect(modal.endTimeInput).toHaveText('2:30 PM');

    // # Switch the user to the 24-hour clock from another session, leaving the dialog open
    await setClockDisplay(userClient, user.id, true);

    // * Verify the open dialog shows the same times in the 24-hour clock and Create stays enabled
    await expect(modal.startTimeInput).toHaveText('14:00');
    await expect(modal.endTimeInput).toHaveText('14:30');
    await expect(modal.createButton).toBeEnabled();

    // # Open the start time list
    await modal.startTimeInput.click();

    // * Verify the list is 24-hour with 14:00 still selected
    await expect(modal.timeOption('14:00')).toHaveAttribute('aria-selected', 'true');
    await expect(modal.timeOption('2:00 PM')).toHaveCount(0);

    // # Close the list and create the event
    await channelsPage.page.keyboard.press('Escape');
    await expect(modal.startTimeInput).toHaveAttribute('aria-expanded', 'false');
    await modal.createButton.click();

    // * Verify the dialog closes without an error
    await expect(modal.container).toBeHidden();

    // * Verify the event is on the calendar from 14:00 to 14:30 on the chosen date
    const created = await waitForEvent(owner, summary);
    expect(created.start.dateTime).toMatch(new RegExp(`^${date}T14:00:00`));
    expect(created.end.dateTime).toMatch(new RegExp(`^${date}T14:30:00`));

    // * Verify the plugin sent Google the chosen times in the calendar's time zone
    if (googleMode() === 'fake') {
        const inserts = (await fakeGoogle.requests()).filter((r) => r.methodId === 'calendar.events.insert');
        expect(inserts).toHaveLength(1);
        expect(inserts[0].body.start).toEqual({dateTime: expect.stringMatching(new RegExp(`^${date}T14:00:00`)), timeZone: calendarTimeZone});
        expect(inserts[0].body.end).toEqual({dateTime: expect.stringMatching(new RegExp(`^${date}T14:30:00`)), timeZone: calendarTimeZone});
    }
});

/**
 * @objective Verify that Escape closes an open time list, guest or channel suggestions, or the date picker without closing the create-event dialog, and closes the dialog once nothing is open
 *
 * @precondition
 * The user's Google connection is seeded directly into the plugin KV store
 */
test('closes open field popups with Escape before closing the create-event dialog', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner} = requireGoogle('owner');

    // # Seed a connected user, open the dialog and fill in the subject
    const {adminClient, user, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    await seedConnectedGoogleUser(user, owner);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.openFromChannelMenu();
    const summary = eventSummary(runId, 'Escape');
    await modal.subjectInput.fill(summary);

    for (const field of [modal.startTimeInput, modal.guestsInput, modal.channelInput]) {
        // # Open the field's list and press Escape
        await field.click();
        await expect(field).toHaveAttribute('aria-expanded', 'true');
        await channelsPage.page.keyboard.press('Escape');

        // * Verify only the list closed and the form kept its subject
        await expect(field).toHaveAttribute('aria-expanded', 'false');
        await expect(modal.container).toBeVisible();
        await expect(modal.subjectInput).toHaveValue(summary);
    }

    // # Open the date picker and press Escape
    await modal.dateInput.click();
    await expect(modal.datePicker).toBeVisible();
    await channelsPage.page.keyboard.press('Escape');

    // * Verify only the date picker closed
    await expect(modal.datePicker).toBeHidden();
    await expect(modal.container).toBeVisible();

    // # Press Escape with nothing open
    await channelsPage.page.keyboard.press('Escape');

    // * Verify the dialog closes
    await expect(modal.container).toBeHidden();
});

/**
 * @objective Verify that a user who is not connected is asked to connect instead of getting the create-event dialog
 */
test('asks a user who is not connected to connect instead of opening the create-event dialog', {tag: '@google_calendar'}, async ({pw}) => {
    // # Enable the plugin and run /gcal event create as a user who is not connected
    const {adminClient, user, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.sendCreateCommand();

    // * Verify the plugin asks the user to connect and no dialog opens
    await expect(modal.notConnectedNotice).toBeVisible();
    await expect(modal.container).toBeHidden();
});

/**
 * @objective Verify that creating an event with a connected teammate as guest inserts it on the organizer's Google calendar in the calendar's time zone, invites the guest with email updates, and announces it in the linked channel
 *
 * @precondition
 * The organizer and the guest each have a Google connection seeded directly into the plugin KV store (owner and collab accounts)
 */
test('creates an event linked to the channel and invites a connected teammate', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner, collab} = requireGoogle('owner', 'collab');

    // # Seed two connected users on the same team
    const {adminClient, user, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    const teammate = await createTeammate(adminClient, team, await pw.random.user('guest'));
    await seedConnectedGoogleUser(user, owner);
    await seedConnectedGoogleUser(teammate, collab);

    // # Open the dialog in Town Square and fill in an event for tomorrow at 10:00 with the teammate as guest
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.openFromChannelMenu();
    const summary = eventSummary(runId, 'Kickoff');
    const date = dateIn(calendarTimeZone, 1);
    await modal.subjectInput.fill(summary);
    await modal.chooseDate(date);
    await modal.chooseStartTime('10:00 AM');
    await modal.addConnectedGuest(teammate.username, pluginDisplayName(teammate));

    // * Verify the dialog links the event to the current channel
    await expect(modal.channelInput).toHaveValue('Town Square');

    // # Create the event
    await modal.createButton.click();

    // * Verify the dialog closes without an error
    await expect(modal.container).toBeHidden();

    // * Verify the plugin announces the event in the channel
    await expect(modal.linkedAnnouncement(summary, user.username)).toBeVisible();

    // * Verify the event is on the organizer's calendar and on the guest's
    const created = await waitForEvent(owner, summary);
    expect(created.start.dateTime).toMatch(new RegExp(`^${date}T10:00:00`));
    expect((created.attendees ?? []).map((a: {email: string}) => a.email)).toContain(collab.email);
    await waitForEvent(collab, summary);

    // * Verify the plugin asked Google to email the guests, with times in the calendar's time zone
    if (googleMode() === 'fake') {
        const inserts = (await fakeGoogle.requests()).filter((r) => r.methodId === 'calendar.events.insert');
        expect(inserts).toHaveLength(1);
        expect(inserts[0].status).toBe(200);
        expect(inserts[0].query.sendUpdates).toBe('all');
        expect(inserts[0].body.start).toEqual({dateTime: expect.stringMatching(new RegExp(`^${date}T10:00:00`)), timeZone: calendarTimeZone});
        expect(inserts[0].body.end).toEqual({dateTime: expect.stringMatching(new RegExp(`^${date}T10:30:00`)), timeZone: calendarTimeZone});
        expect(inserts[0].body.attendees).toEqual([{email: collab.email}]);
    }
});

/**
 * @objective Verify that an event created without a linked channel carries its location and description to Google and is confirmed in a bot DM
 *
 * @precondition
 * The user's Google connection is seeded directly into the plugin KV store
 */
test('creates an event without a channel and confirms it in a bot DM', {tag: '@google_calendar'}, async ({pw}) => {
    const {owner} = requireGoogle('owner');

    // # Seed a connected user and fill in an event with a location and description, without a channel
    const {adminClient, user, team} = await pw.initSetup();
    await ensureGcalPlugin(adminClient);
    await seedConnectedGoogleUser(user, owner);
    const {channelsPage} = await pw.testBrowser.login(user);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const modal = new CreateEventModal(channelsPage);
    await modal.openFromCommand();
    const summary = eventSummary(runId, '1:1');
    await modal.subjectInput.fill(summary);
    await modal.chooseDate(dateIn(calendarTimeZone, 2));
    await modal.chooseStartTime('2:00 PM');
    await modal.locationInput.fill('Room 4');
    await modal.descriptionInput.fill('Quarterly goals');
    await modal.clearLinkedChannel();

    // # Create the event
    await modal.createButton.click();
    await expect(modal.container).toBeHidden();

    // * Verify the bot confirms the event with its time in the calendar's time zone and its location
    const botDM = new GcalBotDM(channelsPage);
    await botDM.open(team.name);
    await expect(botDM.eventCreated).toContainText(summary);
    await expect(botDM.eventCreated).toContainText(`2:00PM - 2:30PM (${calendarTimeZone})`);
    await expect(botDM.eventCreated).toContainText('Room 4');

    // * Verify Google has the event with its location and description
    const created = await waitForEvent(owner, summary);
    expect(created).toMatchObject({summary, location: 'Room 4', description: 'Quarterly goals'});
});
