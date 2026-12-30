// Copyright (c) 2019-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package gcal

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"google.golang.org/api/calendar/v3"

	"github.com/mattermost/mattermost-plugin-mscalendar/calendar/remote"
)

func createMinimalCalendarEvent() calendar.Event {
	return calendar.Event{
		Summary: "test summary",
		Start: &calendar.EventDateTime{
			DateTime: "2023-08-01T00:05:00Z",
			TimeZone: "UTC",
		},
		End: &calendar.EventDateTime{
			DateTime: "2023-08-01T00:10:00Z",
			TimeZone: "UTC",
		},
		Organizer: &calendar.EventOrganizer{
			Email: "gcal-plugin@mattermost.com",
		},
	}
}

func TestConvertGCalEventToRemoteEvent(t *testing.T) {
	for _, tc := range []struct {
		Name  string
		In    func() calendar.Event
		Check func(t *testing.T, event *remote.Event)
	}{
		{
			Name: "minimal fields are correctly converted",
			In:   createMinimalCalendarEvent,
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "test summary", event.Subject)
				require.Equal(t, "2023-08-01T00:05:00", event.Start.DateTime)
				require.Equal(t, "2023-08-01T00:10:00", event.End.DateTime)
				require.Equal(t, "gcal-plugin@mattermost.com", event.Organizer.EmailAddress.Address)
			},
		},
		{
			Name: "conference data is extracted",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.ConferenceData = &calendar.ConferenceData{
					ConferenceSolution: &calendar.ConferenceSolution{
						Name: "example",
					},
					EntryPoints: []*calendar.EntryPoint{{
						Uri: "https://example.com/meeting",
					}},
				}
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "https://example.com/meeting", event.Conference.URL)
				require.Equal(t, "example", event.Conference.Application)
				require.Empty(t, event.Location)
			},
		},
		{
			Name: "location is extracted",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Location = "location"
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "location", event.Location.DisplayName)
			},
		},
		{
			Name: "location and conference data are extracted",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Location = "location"
				evt.ConferenceData = &calendar.ConferenceData{
					ConferenceSolution: &calendar.ConferenceSolution{
						Name: "example",
					},
					EntryPoints: []*calendar.EntryPoint{{
						Uri: "https://example.com/meeting",
					}},
				}
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "https://example.com/meeting", event.Conference.URL)
				require.Equal(t, "example", event.Conference.Application)
				require.Equal(t, "location", event.Location.DisplayName)
			},
		},
		{
			Name: "conference data takes priority over location url",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Location = "https://example.com"
				evt.ConferenceData = &calendar.ConferenceData{
					ConferenceSolution: &calendar.ConferenceSolution{
						Name: "example",
					},
					EntryPoints: []*calendar.EntryPoint{{
						Uri: "https://example.com/meeting",
					}},
				}
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "https://example.com/meeting", event.Conference.URL)
				require.Equal(t, "example", event.Conference.Application)
				require.Empty(t, event.Location)
			},
		},
		{
			Name: "location url used as conference if no conference data is present",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Location = "https://example.com"
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "https://example.com", event.Conference.URL)
				require.Empty(t, event.Conference.Application)
				require.Empty(t, event.Location)
			},
		},
		{
			Name: "hangout link used as conference if no conference data is present",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.HangoutLink = "https://meet.google.com/abc-defg-hij"
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "https://meet.google.com/abc-defg-hij", event.Conference.URL)
				require.Equal(t, googleMeetApplication, event.Conference.Application)
			},
		},
		{
			Name: "conference data takes priority over hangout link",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.HangoutLink = "https://meet.google.com/abc-defg-hij"
				evt.ConferenceData = &calendar.ConferenceData{
					ConferenceSolution: &calendar.ConferenceSolution{
						Name: "example",
					},
					EntryPoints: []*calendar.EntryPoint{{
						Uri: "https://example.com/meeting",
					}},
				}
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "https://example.com/meeting", event.Conference.URL)
				require.Equal(t, "example", event.Conference.Application)
			},
		},
		{
			Name: "self-organized event without attendees is accepted",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Organizer.Self = true
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, remote.EventResponseStatusAccepted, event.ResponseStatus.Response)
				require.True(t, event.IsOrganizer)
				require.False(t, event.ResponseRequested)
			},
		},
		{
			Name: "self-organized focus time event is accepted",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Summary = "Focus time"
				evt.EventType = "focusTime"
				evt.Transparency = GoogleEventBusy
				evt.Organizer.Self = true
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, "Focus time", event.Subject)
				require.Equal(t, RemoteEventBusy, event.ShowAs)
				require.Equal(t, remote.EventResponseStatusAccepted, event.ResponseStatus.Response)
				require.True(t, event.IsOrganizer)
			},
		},
		{
			Name: "organizer's own attendee response takes priority",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Organizer.Self = true
				evt.Attendees = []*calendar.EventAttendee{
					{Email: evt.Organizer.Email, Self: true, Organizer: true, ResponseStatus: GoogleResponseStatusNo},
					{Email: "guest@mattermost.com", ResponseStatus: GoogleResponseStatusYes},
				}
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, remote.EventResponseStatusDeclined, event.ResponseStatus.Response)
				require.True(t, event.IsOrganizer)
			},
		},
		{
			Name: "event organized by someone else without attendees is not answered",
			In:   createMinimalCalendarEvent,
			Check: func(t *testing.T, event *remote.Event) {
				require.Equal(t, remote.EventResponseStatusNotAnswered, event.ResponseStatus.Response)
				require.False(t, event.IsOrganizer)
			},
		},
		{
			Name: "missing organizer does not panic",
			In: func() calendar.Event {
				evt := createMinimalCalendarEvent()
				evt.Organizer = nil
				return evt
			},
			Check: func(t *testing.T, event *remote.Event) {
				require.Empty(t, event.Organizer.EmailAddress.Address)
				require.Equal(t, remote.EventResponseStatusNotAnswered, event.ResponseStatus.Response)
				require.False(t, event.IsOrganizer)
			},
		},
	} {
		t.Run(tc.Name, func(t *testing.T) {
			event := tc.In()
			result := convertGCalEventToRemoteEvent(&event)
			tc.Check(t, result)
		})
	}
}

type googleAPITestTransport struct {
	baseURL *url.URL
}

func (t *googleAPITestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	req = req.Clone(req.Context())
	req.URL.Scheme = t.baseURL.Scheme
	req.URL.Host = t.baseURL.Host
	return http.DefaultTransport.RoundTrip(req)
}

func TestGetDefaultCalendarViewPreservesDeclinedEventsForSidebar(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/calendar/v3/calendars/primary/events" {
			http.NotFound(w, r)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{
			"items": [
				{
					"id": "accepted-event",
					"iCalUID": "accepted-event@google.com",
					"summary": "Accepted event",
					"status": "confirmed",
					"start": {"dateTime": "2026-01-05T09:00:00Z"},
					"end": {"dateTime": "2026-01-05T10:00:00Z"},
					"organizer": {"email": "organizer@example.com"},
					"attendees": [{"email": "user@example.com", "self": true, "responseStatus": "accepted"}]
				},
				{
					"id": "tentative-event",
					"iCalUID": "tentative-event@google.com",
					"summary": "Tentative event",
					"status": "confirmed",
					"start": {"dateTime": "2026-01-05T10:00:00Z"},
					"end": {"dateTime": "2026-01-05T11:00:00Z"},
					"organizer": {"email": "organizer@example.com"},
					"attendees": [{"email": "user@example.com", "self": true, "responseStatus": "tentative"}]
				},
				{
					"id": "unanswered-event",
					"iCalUID": "unanswered-event@google.com",
					"summary": "Unanswered event",
					"status": "confirmed",
					"start": {"dateTime": "2026-01-05T11:00:00Z"},
					"end": {"dateTime": "2026-01-05T12:00:00Z"},
					"organizer": {"email": "organizer@example.com"},
					"attendees": [{"email": "user@example.com", "self": true, "responseStatus": "needsAction"}]
				},
				{
					"id": "declined-event",
					"iCalUID": "declined-event@google.com",
					"summary": "Declined event",
					"status": "confirmed",
					"start": {"dateTime": "2026-01-05T12:00:00Z"},
					"end": {"dateTime": "2026-01-05T13:00:00Z"},
					"organizer": {"email": "organizer@example.com"},
					"attendees": [{"email": "user@example.com", "self": true, "responseStatus": "declined"}]
				}
			]
		}`)
	}))
	defer server.Close()

	baseURL, err := url.Parse(server.URL)
	require.NoError(t, err)

	c := &client{
		httpClient: &http.Client{Transport: &googleAPITestTransport{baseURL: baseURL}},
	}
	events, err := c.GetDefaultCalendarView("", time.Date(2026, 1, 5, 0, 0, 0, 0, time.UTC), time.Date(2026, 1, 6, 0, 0, 0, 0, time.UTC))
	require.NoError(t, err)

	subjects := make([]string, 0, len(events))
	for _, event := range events {
		subjects = append(subjects, event.Subject)
	}
	require.Equal(t, []string{"Accepted event", "Tentative event", "Unanswered event", "Declined event"}, subjects)
	require.NotNil(t, events[3].ResponseStatus)
	require.Equal(t, remote.EventResponseStatusDeclined, events[3].ResponseStatus.Response)
}
