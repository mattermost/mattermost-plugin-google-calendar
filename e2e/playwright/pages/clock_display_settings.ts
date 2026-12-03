// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {expect, type ChannelsPage} from '@mattermost/playwright-lib';

/**
 * Saves Settings > Display > Clock Display through core Mattermost's Settings modal, which the
 * create-event time pickers follow. The library opens the modal and the section; the radio and Save
 * button inside the expanded section have no page object there.
 */
export async function saveClockDisplay(channelsPage: ChannelsPage, clock: '12-hour' | '24-hour') {
    const settings = await channelsPage.openSettings();
    const display = await settings.openDisplayTab();
    await display.expandSection('clockDisplay');
    await display.expandedSection.getByRole('radio', {name: new RegExp(`^${clock} clock`)}).check();
    await display.expandedSection.getByRole('button', {name: 'Save'}).click();
    await expect(display.expandedSection).toHaveCount(0);
    await settings.close();
}
