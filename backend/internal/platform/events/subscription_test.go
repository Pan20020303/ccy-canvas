package events_test

import (
	"sync"
	"testing"
	"time"

	"ccy-canvas/backend/internal/canvassync"
	model "ccy-canvas/backend/internal/modelcatalog/application"
	"ccy-canvas/backend/internal/presence"
)

// Keep a slow, full subscriber connected while others disconnect under load.
// Every delivery path, including dropping the oldest event, must be protected
// against concurrent close. CI exercises these cases with the race detector.
func exerciseDisconnect[T any](t *testing.T, subscribe func() (<-chan T, func()), publish func()) {
	t.Helper()
	slow, stop := subscribe()
	defer stop()
	for range 300 {
		publish()
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 4 {
		wg.Go(func() {
			<-start
			for range 1000 {
				publish()
			}
		})
		wg.Go(func() {
			<-start
			for range 200 {
				ch, unsubscribe := subscribe()
				publish()
				unsubscribe()
				unsubscribe()
				for range ch {
				}
			}
		})
	}
	close(start)
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("subscriber shutdown or publish blocked")
	}
	select {
	case _, open := <-slow:
		if !open {
			t.Fatal("active subscription closed by another client")
		}
	default:
		t.Fatal("active subscription did not receive events")
	}
}

func TestConcurrentDisconnect(t *testing.T) {
	t.Run("task", func(t *testing.T) {
		bus := model.NewTaskEventBus()
		exerciseDisconnect(t, func() (<-chan model.TaskEvent, func()) {
			s, closeSub := bus.Subscribe("user")
			return s.Events(), closeSub
		}, func() { bus.Publish("user", model.TaskEvent{TaskID: "id"}) })
	})
	t.Run("canvas", func(t *testing.T) {
		bus := canvassync.NewBus()
		exerciseDisconnect(t, func() (<-chan canvassync.CanvasEvent, func()) {
			s, closeSub := bus.Subscribe("project")
			return s.Events(), closeSub
		}, func() { bus.Publish("project", canvassync.CanvasEvent{UID: "user", Version: 1}) })
	})
	t.Run("presence", func(t *testing.T) {
		bus := presence.NewBus()
		exerciseDisconnect(t, func() (<-chan presence.PresenceEvent, func()) {
			s, _, closeSub := bus.Subscribe("project", "user")
			return s.Events(), closeSub
		}, func() { bus.Publish("project", presence.PresenceEvent{UID: "user", Type: "presence"}) })
	})
}

func TestPresenceOnlyLeavesOnceAfterLastTab(t *testing.T) {
	bus := presence.NewBus()
	peer, _, stop := bus.Subscribe("project", "peer")
	defer stop()
	_, _, first := bus.Subscribe("project", "user")
	_, _, second := bus.Subscribe("project", "user")
	first()
	first()
	if len(peer.Events()) != 0 {
		t.Fatal("first disconnect announced a user still connected in another tab")
	}
	second()
	second()
	if len(peer.Events()) != 1 || (<-peer.Events()).Type != "leave" {
		t.Fatal("expected exactly one leave")
	}
}

func TestCanvasRevisionSurvivesDeltaOverflow(t *testing.T) {
	bus := canvassync.NewBus()
	s, stop := bus.Subscribe("project")
	for range cap(s.Events()) + 1 {
		bus.Publish("project", canvassync.CanvasEvent{UID: "user"})
	}
	bus.Publish("project", canvassync.CanvasEvent{UID: "user", Version: 23})
	stop()
	var last canvassync.CanvasEvent
	for last = range s.Events() {
	}
	if last.Version != 23 || last.Ops != nil {
		t.Fatalf("last frame = %+v", last)
	}
}
