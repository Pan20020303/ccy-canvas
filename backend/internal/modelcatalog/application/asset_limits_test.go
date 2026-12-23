package application

import (
	"bytes"
	"path/filepath"
	"testing"
)

func TestStagedAssetSizeBoundaries(t *testing.T) {
	for _, tc := range []struct {
		n        int
		expected int64
		valid    bool
	}{
		{15, 15, true}, {16, 16, true}, {17, 17, false}, {15, -1, true}, {16, -1, true}, {17, -1, false}, {15, 16, false}, {16, 15, false},
	} {
		dir := t.TempDir()
		t.Setenv("UPLOAD_DIR", dir)
		_, err := writeSizedAsset(bytes.NewReader(make([]byte, tc.n)), ".mp4", "video/mp4", tc.expected, 16)
		if (err == nil) != tc.valid {
			t.Fatalf("%+v: %v", tc, err)
		}
		files, _ := filepath.Glob(filepath.Join(dir, "staging", "generated", "*", "*"))
		if !tc.valid && len(files) > 0 {
			t.Fatalf("partial left behind %v", files)
		}
		if tc.valid && len(files) != 1 {
			t.Fatal(files)
		}
	}
}
