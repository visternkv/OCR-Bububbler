package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func makeMarker(t *testing.T, base, plugin string) string {
	t.Helper()
	d := filepath.Join(base, "Adobe", "UXP", "PluginsStorage", "PHSP", "24", "External", plugin, "PluginData", "ilin-run-123-abcdef")
	if err := os.MkdirAll(d, 0700); err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(d, startFile)
	if err := os.WriteFile(f, []byte(versionTag), 0600); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestSession(t *testing.T) {
	base := t.TempDir()
	if s, err := openSession(makeMarker(t, base, "other.plugin"), base); err == nil {
		s.cleanup()
		t.Fatal("foreign marker accepted")
	}
	m := makeMarker(t, base, "ai.ilin.manhwa.ocr")
	s, err := openSession(m, base)
	if err != nil {
		t.Fatal(err)
	}
	defer s.cleanup()
	if _, err := openSession(m, base); err == nil {
		t.Fatal("duplicate session")
	}
	var kinds []string
	s.post = func(p string) error {
		var msg struct {
			Kind    string
			ID      int
			Channel string
		}
		if json.Unmarshal([]byte(p), &msg) != nil || msg.ID != 1 || msg.Channel != channel {
			t.Fatal("bad frame")
		}
		kinds = append(kinds, msg.Kind)
		return nil
	}
	recv := func(kind string, id int) {
		b, _ := json.Marshal(map[string]any{"channel": channel, "kind": kind, "id": id})
		if err := s.receive(b); err != nil {
			t.Fatal(err)
		}
	}
	recv("ready", 0)
	if !s.exists("online") {
		t.Fatal("not ready")
	}
	data := make([]byte, 256*1024)
	if err := s.write("input.bin", data); err != nil {
		t.Fatal(err)
	}
	submit := func(id int, action string, n int) error {
		b, _ := json.Marshal(map[string]any{"action": action, "id": id, "bytes": n})
		if err := s.write("request.json", b); err != nil {
			t.Fatal(err)
		}
		if err := s.write("submit", []byte("1")); err != nil {
			t.Fatal(err)
		}
		_, err := s.tick()
		return err
	}
	if err := submit(1, "read-tile", len(data)); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(kinds) != "[begin chunk chunk run]" || s.exists("input.bin") {
		t.Fatal("bad job lifecycle")
	}
	recv("result", 2)
	if s.exists("result-2.json") || !s.processing {
		t.Fatal("accepted wrong ID")
	}
	recv("progress", 1)
	recv("result", 1)
	if !s.exists("result-1.json") || s.exists("progress.json") || s.processing {
		t.Fatal("missing result")
	}
	if submit(2, "custom", 0) == nil || submit(2, "read-tile", 42) == nil || submit(3, "start-scan", 0) == nil {
		t.Fatal("accepted invalid input")
	}
	if err := s.write("stop", nil); err != nil {
		t.Fatal(err)
	}
	if keep, _ := s.tick(); keep {
		t.Fatal("did not stop")
	}
}

// The integration harness exchanges WebView2 messages over stdio only in
// this test process. It exercises the production file protocol unchanged.
func TestLocalBridge(t *testing.T) {
	base := os.Getenv("ILIN_BRIDGE_TEST_CONFIG")
	if base == "" {
		t.Skip("launched by checks/verify-compat.cjs")
	}
	s, err := openSession(os.Getenv("ILIN_BRIDGE_TEST_MARKER"), base)
	if err != nil {
		t.Fatal(err)
	}
	defer s.cleanup()
	s.post = func(p string) error { _, err := fmt.Println("TO_ENGINE " + p); return err }
	input := make(chan string)
	go func() {
		defer close(input)
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(make([]byte, 65536), 16<<20)
		for scanner.Scan() {
			input <- scanner.Text()
		}
	}()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case line, ok := <-input:
			if !ok {
				return
			}
			if err := s.receive([]byte(line)); err != nil {
				t.Fatal(err)
			}
		case <-ticker.C:
			keep, err := s.tick()
			if err != nil {
				t.Fatal(err)
			}
			if !keep {
				return
			}
		}
	}
}
