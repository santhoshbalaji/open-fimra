package main

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func scheduleTime(raw string) time.Time {
	at, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		panic(err)
	}
	return at
}

func TestWindowPollScheduleNext(t *testing.T) {
	for _, tc := range []struct {
		name, windows, after, want string
		fast, idle                 time.Duration
	}{
		{"idle grid", "08:00-10:00", "2025-01-02T07:07:00Z", "2025-01-02T07:30:00Z", 5, 30},
		{"enter before next idle tick", "08:10-10:00", "2025-01-02T08:07:00Z", "2025-01-02T08:10:00Z", 5, 30},
		{"restart mid-window", "08:00-10:00", "2025-01-02T08:07:12Z", "2025-01-02T08:10:00Z", 5, 30},
		{"strictly after a tick", "08:00-10:00", "2025-01-02T08:10:00Z", "2025-01-02T08:15:00Z", 5, 30},
		{"end uses idle grid", "08:00-09:50", "2025-01-02T09:46:00Z", "2025-01-02T10:00:00Z", 5, 30},
		{"end may be an idle tick", "08:00-10:00", "2025-01-02T09:56:00Z", "2025-01-02T10:00:00Z", 5, 30},
		{"avoid sharing fast bucket", "08:00-09:19", "2025-01-02T09:18:00Z", "2025-01-02T09:40:00Z", 6, 20},
		{"nonaligned start", "08:02-10:00", "2025-01-02T08:01:00Z", "2025-01-02T08:05:00Z", 5, 30},
		{"24:00 ends at midnight", "22:00-24:00", "2025-01-02T23:59:00Z", "2025-01-03T00:00:00Z", 5, 30},
		{"wrap continues after midnight", "22:00-02:00", "2025-01-02T23:59:00Z", "2025-01-03T00:00:00Z", 5, 30},
		{"wrapped window stays fast", "22:00-02:00", "2025-01-03T00:01:00Z", "2025-01-03T00:05:00Z", 5, 30},
		{"wrap ends before next fast tick", "22:00-02:50", "2025-01-03T02:46:00Z", "2025-01-03T03:00:00Z", 5, 30},
		{"adjacent windows", "08:00-09:00,09:00-10:00", "2025-01-02T08:59:59.999999999Z", "2025-01-02T09:00:00Z", 5, 30},
		{"UTC over spring DST gap", "06:00-08:00", "2025-03-09T01:59:00-05:00", "2025-03-09T07:00:00Z", 5, 30},
		{"UTC over autumn DST fold", "05:00-08:00", "2025-11-02T01:59:00-04:00", "2025-11-02T06:00:00Z", 5, 30},
	} {
		t.Run(tc.name, func(t *testing.T) {
			windows, err := parsePollWindows(tc.windows)
			if err != nil {
				t.Fatal(err)
			}
			schedule := windowPollSchedule{tc.fast * time.Minute, tc.idle * time.Minute, windows}
			got := schedule.Next(scheduleTime(tc.after))
			if got != scheduleTime(tc.want) {
				t.Errorf("Next(%s) = %s, want %s in UTC", tc.after, got, tc.want)
			}
		})
	}
}

func TestWindowPollSettings(t *testing.T) {
	const prefix = "FIMRA_CDSE_POLL"
	for _, tc := range []struct {
		name, fast, windows, idle, wantError string
	}{
		{name: "flat default"},
		{"defaults and wrapping windows", "", "21:00-02:00, 04:00-08:00", "20m", ""},
		{"adjacent full day", "30m", "12:00-24:00,00:00-12:00", "30m", ""},
		{"wrap ends at zero", "1m", "23:00-00:00", "1m", ""},
		{"too-fast interval", "59s", "", "", "_INTERVAL"},
		{"too-slow interval", "31m", "", "", "_INTERVAL"},
		{"missing idle", "", "08:00-10:00", "", "set together"},
		{"missing windows", "", "", "20m", "set together"},
		{"invalid idle", "", "08:00-10:00", "slow", "_IDLE_INTERVAL"},
		{"idle exceeds max", "", "08:00-10:00", "31m", "_IDLE_INTERVAL"},
		{"idle below fast", "", "08:00-10:00", "9m", "must be at least"},
		{"bad syntax", "", "8:00-10:00", "20m", "HH:MM"},
		{"bad minute", "", "08:61-10:00", "20m", "HH:MM"},
		{"empty window", "", "08:00-08:00", "20m", "HH:MM"},
		{"24:00 cannot start", "", "24:00-10:00", "20m", "HH:MM"},
		{"bad end", "", "08:00-24:01", "20m", "HH:MM"},
		{"empty list item", "", "08:00-10:00,", "20m", "HH:MM"},
		{"overlap", "", "08:00-10:00,09:00-11:00", "20m", "overlap"},
		{"wrap overlap", "", "21:00-02:00,01:00-03:00", "20m", "overlap"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv(prefix+"_INTERVAL", tc.fast)
			t.Setenv(prefix+"_WINDOWS", tc.windows)
			t.Setenv(prefix+"_IDLE_INTERVAL", tc.idle)
			got, err := readWindowPollSettings(prefix, "10m", true)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), prefix) || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("settings error = %v, want %s", err, tc.wantError)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if (got.schedule == nil) != (tc.windows == "") {
				t.Errorf("schedule = %v, windows = %q", got.schedule, tc.windows)
			}
			if tc.fast == "" && got.interval != 10*time.Minute {
				t.Errorf("default interval = %s, want 10m", got.interval)
			}
		})
	}
}

func TestDisabledWindowPollSettings(t *testing.T) {
	const prefix = "FIMRA_NOAA_NODD_POLL"
	t.Setenv(prefix+"_INTERVAL", "invalid")
	t.Setenv(prefix+"_WINDOWS", "")
	t.Setenv(prefix+"_IDLE_INTERVAL", "")
	if _, err := readWindowPollSettings(prefix, "5m", false); err != nil {
		t.Fatalf("disabled flat poll should ignore the interval: %v", err)
	}
	t.Setenv(prefix+"_INTERVAL", "5m")
	t.Setenv(prefix+"_WINDOWS", "08:00-10:00")
	if _, err := readWindowPollSettings(prefix, "5m", false); err == nil || !strings.Contains(err.Error(), "set together") {
		t.Fatalf("disabled poll should validate the configured schedule, got %v", err)
	}
}

func TestLSASAFPollMinutes(t *testing.T) {
	for _, tc := range []struct {
		name, raw, wantError string
		want                 hourlyPollSchedule
	}{
		{"flat default", "", "", nil},
		{"sort and trim", "59, 00, 8", "", hourlyPollSchedule{0, 8, 59}},
		{"one probe", "34", "", hourlyPollSchedule{34}},
		{"duplicate", "8,08", "distinct", nil},
		{"negative", "-1", "0 to 59", nil},
		{"too large", "60", "0 to 59", nil},
		{"fractional", "3.5", "0 to 59", nil},
		{"signed", "+7", "0 to 59", nil},
		{"empty entry", "34,,54", "0 to 59", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FIMRA_LSASAF_POLL_MINUTES", tc.raw)
			got, err := readLSASAFPollMinutes()
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), "FIMRA_LSASAF_POLL_MINUTES") || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("minutes error = %v, want %s", err, tc.wantError)
				}
				return
			}
			if err != nil || !slices.Equal(got, tc.want) {
				t.Errorf("minutes = %v, %v, want %v", got, err, tc.want)
			}
		})
	}
}

func TestHourlyPollScheduleNext(t *testing.T) {
	minutes := hourlyPollSchedule{0, 34, 44, 54}
	for _, tc := range []struct{ name, after, want string }{
		{"before main at midnight", "2025-01-02T23:59:59Z", "2025-01-03T00:00:00Z"},
		{"strictly after main", "2025-01-03T00:00:00Z", "2025-01-03T00:34:00Z"},
		{"restart between probes", "2025-01-03T00:36:00Z", "2025-01-03T00:44:00Z"},
		{"UTC across hour", "2025-01-03T01:54:05+01:00", "2025-01-03T01:00:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := minutes.Next(scheduleTime(tc.after)); got != scheduleTime(tc.want) {
				t.Errorf("Next(%s) = %s, want %s in UTC", tc.after, got, tc.want)
			}
		})
	}
}
