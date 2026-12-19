package main

import (
	"cmp"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/riverqueue/river"
)

const utcDay = 24 * time.Hour

// pollWindow is a half-open range of offsets from UTC midnight. A window
// that wraps midnight is split into two ranges when parsed.
type pollWindow struct {
	start, end time.Duration
}

type windowPollSchedule struct {
	fast, idle time.Duration
	windows    []pollWindow
}

func (s windowPollSchedule) Next(after time.Time) time.Time {
	from := after.UTC().Add(time.Nanosecond)
	for {
		fast, until := s.segment(from)
		interval := s.idle
		if fast {
			interval = s.fast
		}
		candidate := from.Truncate(interval)
		if candidate.Before(from) {
			candidate = candidate.Add(interval)
		}
		if !fast {
			// The last fast tick can share a River bucket with an idle
			// tick when the two grids are offset at the window end.
			if bucketFast, _ := s.segment(candidate.Truncate(s.fast)); bucketFast {
				candidate = candidate.Add(s.idle)
			}
		}
		if candidate.Before(until) {
			return candidate
		}
		from = until
	}
}

func (s windowPollSchedule) segment(at time.Time) (fast bool, until time.Time) {
	midnight := at.Truncate(utcDay)
	offset := at.Sub(midnight)
	for _, window := range s.windows {
		if offset < window.start {
			return false, midnight.Add(window.start)
		}
		if offset < window.end {
			return true, midnight.Add(window.end)
		}
	}
	return false, midnight.Add(utcDay)
}

func parsePollWindows(raw string) ([]pollWindow, error) {
	var windows []pollWindow
	for _, part := range strings.Split(raw, ",") {
		startText, endText, ok := strings.Cut(strings.TrimSpace(part), "-")
		start, startOK := pollClockOffset(startText)
		end, endOK := pollClockOffset(endText)
		if !ok || !startOK || !endOK || start == utcDay || start == end {
			return nil, fmt.Errorf("expected nonempty HH:MM-HH:MM UTC windows (24:00 is allowed only as an end)")
		}
		if end < start {
			windows = append(windows, pollWindow{start, utcDay})
			if end > 0 {
				windows = append(windows, pollWindow{0, end})
			}
		} else {
			windows = append(windows, pollWindow{start, end})
		}
	}
	slices.SortFunc(windows, func(a, b pollWindow) int { return cmp.Compare(a.start, b.start) })
	for i := 1; i < len(windows); i++ {
		if windows[i].start < windows[i-1].end {
			return nil, fmt.Errorf("UTC windows must not overlap")
		}
	}
	return windows, nil
}

func pollClockOffset(raw string) (time.Duration, bool) {
	if raw == "24:00" {
		return utcDay, true
	}
	clock, err := time.Parse("15:04", raw)
	if len(raw) != len("00:00") || err != nil {
		return 0, false
	}
	return time.Duration(clock.Hour())*time.Hour + time.Duration(clock.Minute())*time.Minute, true
}

func readPollInterval(name, fallback string, maxInterval time.Duration) (time.Duration, error) {
	interval, err := time.ParseDuration(envOr(name, fallback))
	if err != nil || interval < time.Minute || interval > maxInterval {
		return 0, fmt.Errorf("%s must be a duration from 1m to %dm", name, maxInterval/time.Minute)
	}
	return interval, nil
}

type windowPollSettings struct {
	interval time.Duration
	schedule *windowPollSchedule
}

func readWindowPollSettings(prefix, defaultInterval string, enabled bool) (windowPollSettings, error) {
	const maxInterval = 30 * time.Minute
	windowsName, idleName := prefix+"_WINDOWS", prefix+"_IDLE_INTERVAL"
	rawWindows, rawIdle := os.Getenv(windowsName), os.Getenv(idleName)
	if !enabled && rawWindows == "" && rawIdle == "" {
		return windowPollSettings{}, nil
	}
	fast, err := readPollInterval(prefix+"_INTERVAL", defaultInterval, maxInterval)
	if err != nil {
		return windowPollSettings{}, err
	}
	settings := windowPollSettings{interval: fast}
	if rawWindows == "" && rawIdle == "" {
		return settings, nil
	}
	if rawWindows == "" || rawIdle == "" {
		return windowPollSettings{}, fmt.Errorf("%s and %s must be set together", windowsName, idleName)
	}
	windows, err := parsePollWindows(rawWindows)
	if err != nil {
		return windowPollSettings{}, fmt.Errorf("%s: %w", windowsName, err)
	}
	idle, err := readPollInterval(idleName, "", maxInterval)
	if err != nil {
		return windowPollSettings{}, err
	}
	if idle < fast {
		return windowPollSettings{}, fmt.Errorf("%s must be at least %s_INTERVAL", idleName, prefix)
	}
	settings.schedule = &windowPollSchedule{fast: fast, idle: idle, windows: windows}
	return settings, nil
}

func (s windowPollSettings) job(args river.JobArgs, opts river.InsertOpts) periodicJob {
	if s.schedule == nil {
		return newPeriodicJob(s.interval, args, opts)
	}
	return newScheduledPeriodicJob(*s.schedule, s.interval, args, opts)
}

type hourlyPollSchedule []int

func (s hourlyPollSchedule) Next(after time.Time) time.Time {
	hour := after.UTC().Truncate(time.Hour)
	for _, minute := range s {
		slot := hour.Add(time.Duration(minute) * time.Minute)
		if slot.After(after) {
			return slot
		}
	}
	return hour.Add(time.Hour + time.Duration(s[0])*time.Minute)
}

func readLSASAFPollMinutes() (hourlyPollSchedule, error) {
	const name = "FIMRA_LSASAF_POLL_MINUTES"
	raw := os.Getenv(name)
	if raw == "" {
		return nil, nil
	}
	var minutes hourlyPollSchedule
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		minute, err := strconv.Atoi(part)
		if err != nil || strings.HasPrefix(part, "+") || strings.HasPrefix(part, "-") || len(part) > 2 || minute > 59 {
			return nil, fmt.Errorf("%s must list UTC minutes from 0 to 59", name)
		}
		if slices.Contains(minutes, minute) {
			return nil, fmt.Errorf("%s must list distinct UTC minutes", name)
		}
		minutes = append(minutes, minute)
	}
	slices.Sort(minutes)
	return minutes, nil
}

// previousProbes returns the earlier slots in the same hour for a fallback.
func (s hourlyPollSchedule) previousProbes(slot time.Time) []time.Time {
	hour := slot.UTC().Truncate(time.Hour)
	var previous []time.Time
	for _, minute := range s {
		at := hour.Add(time.Duration(minute) * time.Minute)
		if at.Equal(slot) {
			return previous
		}
		if at.After(slot) {
			break
		}
		previous = append(previous, at)
	}
	return nil
}
