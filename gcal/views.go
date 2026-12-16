// Copyright (c) 2019-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

package gcal

import (
	"context"
	"time"

	"github.com/pkg/errors"
	"google.golang.org/api/calendar/v3"
	"google.golang.org/api/option"

	"github.com/mattermost/mattermost-plugin-mscalendar/calendar/remote"
	"github.com/mattermost/mattermost-plugin-mscalendar/calendar/utils"
)

const (
	RemoteEventBusy = "busy"
	RemoteEventFree = "free"

	GoogleEventBusy = "opaque"
	GoogleEventFree = "transparent"

	GoogleResponseStatusYes   = "accepted"
	GoogleResponseStatusMaybe = "tentative"
	GoogleResponseStatusNo    = "declined"
	GoogleResponseStatusNone  = "needsAction"

	googleMeetApplication = "Google Meet"

	// gcalDateFormat is the date-only layout Google uses for all-day events.
	gcalDateFormat = "2006-01-02"
)

var responseStatusConversion = map[string]string{
	GoogleResponseStatusYes:   remote.EventResponseStatusAccepted,
	GoogleResponseStatusMaybe: remote.EventResponseStatusTentative,
	GoogleResponseStatusNo:    remote.EventResponseStatusDeclined,
	GoogleResponseStatusNone:  remote.EventResponseStatusNotAnswered,
}

func (c *client) GetDefaultCalendarView(_ string, start, end time.Time) ([]*remote.Event, error) {
	service, err := calendar.NewService(context.Background(), option.WithHTTPClient(c.httpClient))
	if err != nil {
		return nil, errors.Wrap(err, "gcal GetDefaultCalendarView, error creating service")
	}

	req := service.Events.
		List(defaultCalendarName).
		EventTypes("default", "focusTime").
		TimeMin(start.Format(time.RFC3339)).
		TimeMax(end.Format(time.RFC3339)).
		SingleEvents(true).
		ShowDeleted(false).
		ShowHiddenInvitations(false).
		OrderBy("startTime").
		Context(context.TODO())

	result, err := req.Do()
	if err != nil {
		return nil, errors.Wrap(err, "gcal GetDefaultCalendarView, error performing request")
	}

	if len(result.Items) == 0 {
		return []*remote.Event{}, nil
	}

	events := []*remote.Event{}
	for _, event := range result.Items {
		if event.ICalUID == "" {
			continue
		}

		remoteEvent := convertGCalEventToRemoteEvent(event)
		if remoteEvent.ResponseStatus != nil && remoteEvent.ResponseStatus.Response == remote.EventResponseStatusDeclined {
			continue
		}

		events = append(events, remoteEvent)
	}

	return events, nil
}

func convertGCalEventDateTimeToRemoteDateTime(dt *calendar.EventDateTime) *remote.DateTime {
	// Handle all-day events
	if len(dt.Date) > 0 {
		t, _ := time.Parse(gcalDateFormat, dt.Date)
		return remote.NewDateTime(t.UTC(), "UTC")
	}

	t, _ := time.Parse(time.RFC3339, dt.DateTime)
	return remote.NewDateTime(t.UTC(), "UTC")
}

func convertGCalEventToRemoteEvent(event *calendar.Event) *remote.Event {
	showAs := RemoteEventBusy
	if event.Transparency == GoogleEventFree {
		showAs = RemoteEventFree
	}

	start := convertGCalEventDateTimeToRemoteDateTime(event.Start)
	end := convertGCalEventDateTimeToRemoteDateTime(event.End)

	var conference *remote.Conference
	var location *remote.Location

	switch {
	case event.ConferenceData != nil && len(event.ConferenceData.EntryPoints) > 0:
		conference = &remote.Conference{
			URL: event.ConferenceData.EntryPoints[0].Uri,
		}
		if event.ConferenceData.ConferenceSolution != nil {
			conference.Application = event.ConferenceData.ConferenceSolution.Name
		}
	case event.HangoutLink != "":
		conference = &remote.Conference{
			URL:         event.HangoutLink,
			Application: googleMeetApplication,
		}
	case utils.IsURL(event.Location):
		conference = &remote.Conference{
			URL: event.Location,
		}
	}

	if !utils.IsURL(event.Location) {
		location = &remote.Location{
			DisplayName: event.Location,
		}
	}

	organizerEmail := ""
	if event.Organizer != nil {
		organizerEmail = event.Organizer.Email
	}
	organizer := &remote.Attendee{
		EmailAddress: &remote.EmailAddress{
			Name:    organizerEmail,
			Address: organizerEmail,
		},
	}

	responseStatus := &remote.EventResponseStatus{
		Response: remote.EventResponseStatusNotAnswered,
	}
	responseRequested := false
	isOrganizer := false
	foundSelfAttendee := false

	attendees := []*remote.Attendee{}
	for _, attendee := range event.Attendees {
		attendees = append(attendees, &remote.Attendee{
			Status: &remote.EventResponseStatus{
				Response: attendee.ResponseStatus,
			},
			EmailAddress: &remote.EmailAddress{
				Name:    attendee.Email,
				Address: attendee.Email,
			},
		})

		if attendee.Self {
			foundSelfAttendee = true
			if attendee.ResponseStatus == GoogleResponseStatusNone {
				responseRequested = true
			}

			response := responseStatusConversion[attendee.ResponseStatus]
			responseStatus.Response = response

			isOrganizer = attendee.Organizer
		}
	}

	// Google omits attendees entirely for events without guests, so ownership comes from the organizer.
	if !foundSelfAttendee && event.Organizer != nil && event.Organizer.Self {
		responseStatus.Response = remote.EventResponseStatusAccepted
		isOrganizer = true
	}

	isAllDay := len(event.Start.Date) > 0 // if Date field is present, it is all-day. as opposed to DateTime field

	return &remote.Event{
		ID:                event.Id,
		ICalUID:           event.ICalUID,
		Subject:           event.Summary,
		Body:              &remote.ItemBody{Content: event.Description},
		BodyPreview:       event.Description, // GCAL TODO no body preview available?
		IsAllDay:          isAllDay,
		ShowAs:            showAs,
		Weblink:           event.HtmlLink,
		Start:             start,
		End:               end,
		Location:          location,
		Conference:        conference,
		Organizer:         organizer,
		Attendees:         attendees,
		ResponseStatus:    responseStatus,
		IsCancelled:       event.Status == "cancelled",
		IsOrganizer:       isOrganizer,
		ResponseRequested: responseRequested,
		// 	Importance                 string
		// 	ReminderMinutesBeforeStart int
	}
}

func (c *client) DoBatchViewCalendarRequests(_ []*remote.ViewCalendarParams) ([]*remote.ViewCalendarResponse, error) {
	return nil, remote.ErrNotImplemented
}
