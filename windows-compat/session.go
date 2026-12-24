package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const channel = "ilin-ocr-v1"
const startFile = "start.ilinocr"
const versionTag = "ILIN OCR session 1"
const maxInput = 24000000

var sessionName = regexp.MustCompile("^ilin-run-[0-9]+-[a-z0-9]{6,32}$")
var pluginFolder = regexp.MustCompile("(?i)^ai[.]ilin[.]manhwa[.]ocr(_[0-9]+[.][0-9]+[.][0-9]+)?$")

// The per-user association accepts only a fresh marker in ILIN's own UXP
// storage. Neither the marker nor a message can select a script or a path.
func openSession(path, config string) (*session, error) {
	if !filepath.IsAbs(path) || filepath.Base(path) != startFile {
		return nil, errors.New("invalid marker")
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	base, err := filepath.EvalSymlinks(filepath.Join(config, "Adobe", "UXP"))
	if err != nil {
		return nil, err
	}
	rel, err := filepath.Rel(base, dir)
	parent := filepath.Dir(dir)
	if err != nil || !filepath.IsLocal(rel) || !sessionName.MatchString(filepath.Base(dir)) ||
		!strings.EqualFold(filepath.Base(parent), "PluginData") || !pluginFolder.MatchString(filepath.Base(filepath.Dir(parent))) {
		return nil, errors.New("not an ILIN data folder")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	s := &session{root: root, dir: dir, last: time.Now()}
	marker, err := s.read(startFile, 64)
	info, statErr := root.Stat(startFile)
	if err != nil || statErr != nil || time.Since(info.ModTime()) > 10*time.Minute || string(marker) != versionTag {
		root.Close()
		return nil, errors.New("expired marker")
	}
	lock, err := root.OpenFile("active", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		root.Close()
		return nil, err
	}
	lock.Close()
	return s, nil
}

type session struct {
	root               *os.Root
	dir                string
	last               time.Time
	seq                int
	online, processing bool
	post               func(string) error
}

func (s *session) read(name string, limit int64) ([]byte, error) {
	f, err := s.root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit+1))
	if int64(len(b)) > limit {
		return nil, errors.New("Файл для OCR слишком велик.")
	}
	return b, err
}
func (s *session) exists(name string) bool {
	_, err := s.root.Stat(name)
	return err == nil
}
func (s *session) write(name string, b []byte) error {
	f, err := s.root.OpenFile("reply.tmp", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer s.root.Remove("reply.tmp")
	_, err = f.Write(b)
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return s.root.Rename("reply.tmp", name)
}
func (s *session) fail(message string) {
	data, _ := json.Marshal(map[string]string{"message": message})
	_ = s.write("failure.json", data)
}

func (s *session) cleanup() {
	if s.seq > 0 {
		_ = s.root.Remove(fmt.Sprintf("result-%d.json", s.seq))
	}
	for _, name := range []string{startFile, "active", "online", "stop", "submit", "request.json", "input.bin", "progress.json", "reply.tmp"} {
		s.root.Remove(name)
	}
	s.root.Close()
	// Never recursively delete directories, including on a failed session.
	_ = os.Remove(s.dir)
}

type request struct {
	ID     int             `json:"id"`
	Action string          `json:"action"`
	Data   json.RawMessage `json:"data"`
	Bytes  int             `json:"bytes"`
}

func (s *session) send(kind string, body map[string]any) error {
	body["kind"] = kind
	body["channel"] = channel
	body["id"] = s.seq
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	return s.post(string(b))
}

func (s *session) submit() error {
	defer s.root.Remove("request.json")
	defer s.root.Remove("input.bin")
	data, err := s.read("request.json", 16<<20)
	if err != nil {
		return err
	}
	var r request
	if json.Unmarshal(data, &r) != nil || r.ID != s.seq+1 || r.Bytes < 0 || r.Bytes > maxInput {
		return errors.New("invalid request")
	}
	switch r.Action {
	case "start-scan", "read-tile", "end-scan", "validate-translation", "read-translation":
	default:
		return errors.New("unknown command")
	}
	var b []byte
	if r.Bytes > 0 {
		b, err = s.read("input.bin", maxInput)
		if err != nil || len(b) != r.Bytes {
			return errors.New("incomplete input")
		}
	}
	s.seq = r.ID
	s.processing = true
	s.last = time.Now()
	if err := s.send("begin", map[string]any{"action": r.Action, "data": r.Data, "bytes": len(b)}); err != nil {
		return err
	}
	for len(b) > 0 {
		n := min(len(b), 192*1024)
		if err := s.send("chunk", map[string]any{"data": base64.StdEncoding.EncodeToString(b[:n])}); err != nil {
			return err
		}
		b = b[n:]
	}
	return s.send("run", map[string]any{})
}

func (s *session) receive(data []byte) error {
	var m struct {
		Channel, Kind string
		ID            int
	}
	if !json.Valid(data) || json.Unmarshal(data, &m) != nil || m.Channel != channel {
		return nil
	}
	if m.Kind == "ready" && !s.online {
		s.online = true
		s.last = time.Now()
		return s.write("online", []byte("1"))
	}
	if !s.processing || m.ID != s.seq {
		return nil
	}
	switch m.Kind {
	case "progress":
		// A missing progress update is harmless while Photoshop holds the file open.
		_ = s.write("progress.json", data)
	case "result", "error":
		s.last = time.Now()
		s.processing = false
		s.root.Remove("progress.json")
		return s.write(fmt.Sprintf("result-%d.json", s.seq), bytes.Clone(data))
	}
	return nil
}
func (s *session) tick() (bool, error) {
	if s.exists("stop") || time.Since(s.last) > 10*time.Minute {
		return false, nil
	}
	if !s.online && time.Since(s.last) > 25*time.Second {
		return false, errors.New("OCR webview did not start")
	}
	if s.online && !s.processing && s.exists("submit") {
		// UXP can create the empty file before its write completes on Windows.
		if marker, err := s.read("submit", 4); err != nil || len(marker) == 0 {
			return true, nil
		}
		if err := s.root.Remove("submit"); err != nil {
			if errors.Is(err, os.ErrPermission) {
				return true, nil
			}
			return false, err
		}
		if err := s.submit(); err != nil {
			return false, err
		}
	}
	return true, nil
}
