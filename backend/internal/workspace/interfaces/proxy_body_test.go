package interfaces

import (
	"io"
	"strings"
	"testing"
)

func TestProxyBodyRejectsUnknownLengthOverflow(t *testing.T) {
	for _, n := range []int{7, 8, 9} {
		body := &proxyBody{reader: strings.NewReader(strings.Repeat("x", n)), remaining: 8}
		data, err := io.ReadAll(body)
		if len(data) != min(n, 8) || body.failed != (n > 8) || (err != nil) != body.failed {
			t.Fatalf("n=%d, len=%d failed=%v err=%v", n, len(data), body.failed, err)
		}
	}
}

func TestResizeHostsAreExactSuffixes(t *testing.T) {
	for _, host := range []string{"fakealiyuncs.com", "x.myqcloud.com.example.org"} {
		if supportsThumbnail("https://" + host + "/image.png") {
			t.Fatal(host)
		}
	}
}
