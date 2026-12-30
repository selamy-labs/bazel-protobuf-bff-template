package calls

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"
)

// Answer is what the server showed for one call. Neither Served nor Unjudged means not served.
type Answer struct {
	Served bool
	// Unjudged says the reply cannot tell, for instance because authentication refused the probe.
	Unjudged bool
	Detail   string
}

const (
	replyLimit   = 1 << 20
	endOfStream  = 0b10
	envelopeSize = 5
)

// Probe sends every call an empty message over the Connect protocol and reads the answer. A handler that
// embeds the generated Unimplemented type registers every call, so a list of registered calls would count
// it as served. Its answer, `unimplemented`, does not. The header must carry a credential the handler accepts.
func Probe(handler http.Handler, calls []Call, header http.Header, patience time.Duration) map[string]Answer {
	server := httptest.NewUnstartedServer(handler)
	server.EnableHTTP2 = true // a bidirectional stream needs it
	server.StartTLS()
	defer server.Close()
	client := server.Client()
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	answers := make(map[string]Answer, len(calls))
	for _, call := range calls {
		answers[call.Procedure] = ask(client, server.URL, call, header, patience)
	}
	return answers
}

func ask(client *http.Client, url string, call Call, header http.Header, patience time.Duration) Answer {
	ctx, cancel := context.WithTimeout(context.Background(), patience)
	defer cancel()
	contentType, body := "application/proto", []byte(nil)
	if call.Streaming {
		contentType, body = "application/connect+proto", make([]byte, envelopeSize) // one empty message
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, url+call.Procedure, bytes.NewReader(body))
	if err != nil {
		return Answer{Unjudged: true, Detail: err.Error()}
	}
	request.Header = header.Clone()
	if request.Header == nil {
		request.Header = http.Header{}
	}
	request.Header.Set("Content-Type", contentType)
	request.Header.Set("Connect-Protocol-Version", "1")
	response, err := client.Do(request)
	if err != nil {
		return Answer{Unjudged: true, Detail: err.Error()}
	}
	defer func() { _ = response.Body.Close() }()
	if call.Streaming && response.StatusCode == http.StatusOK && mediaType(response) == contentType {
		return readStream(response.Body)
	}
	reply, err := io.ReadAll(io.LimitReader(response.Body, replyLimit))
	if err != nil {
		return Answer{Unjudged: true, Detail: err.Error()}
	}
	return readReply(response, contentType, reply)
}

func readReply(response *http.Response, contentType string, reply []byte) Answer {
	media := mediaType(response)
	if response.StatusCode == http.StatusOK && media == contentType {
		return Answer{Served: true, Detail: "ok"}
	}
	var failure struct {
		Code string `json:"code"`
	}
	if response.StatusCode != http.StatusOK && media == "application/json" && json.Unmarshal(reply, &failure) == nil && failure.Code != "" {
		return fromCode(failure.Code)
	}
	detail := fmt.Sprintf("no Connect reply: HTTP %d %s", response.StatusCode, media)
	// An unrouted path is not found, or falls through to the web pages.
	unrouted := response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusMethodNotAllowed ||
		(response.StatusCode == http.StatusOK && media == "text/html")
	return Answer{Unjudged: !unrouted, Detail: detail}
}

// readStream reads the first envelope. A message shows the call is served, and an end carries its error.
func readStream(body io.Reader) Answer {
	var prefix [envelopeSize]byte
	if _, err := io.ReadFull(body, prefix[:]); err != nil {
		return Answer{Unjudged: true, Detail: err.Error()}
	}
	if prefix[0]&endOfStream == 0 {
		return Answer{Served: true, Detail: "ok"}
	}
	size := binary.BigEndian.Uint32(prefix[1:])
	if size > replyLimit {
		return Answer{Unjudged: true, Detail: "the end of the stream is too large"}
	}
	end := make([]byte, size)
	if _, err := io.ReadFull(body, end); err != nil {
		return Answer{Unjudged: true, Detail: err.Error()}
	}
	var trailer struct {
		Error *struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(end, &trailer); err != nil {
		return Answer{Unjudged: true, Detail: "the end of the stream is unreadable: " + err.Error()}
	}
	if trailer.Error == nil {
		return Answer{Served: true, Detail: "ok"}
	}
	return fromCode(trailer.Error.Code)
}

// fromCode reads a Connect error code. These can be sent before a handler is reached, or can hide what the
// handler said, so they prove nothing either way.
func fromCode(code string) Answer {
	switch code {
	case "unimplemented":
		return Answer{Detail: code}
	case "unauthenticated", "permission_denied", "internal", "unknown", "deadline_exceeded", "canceled", "resource_exhausted", "":
		return Answer{Unjudged: true, Detail: "the server answered " + fmt.Sprintf("%q", code)}
	default:
		return Answer{Served: true, Detail: code}
	}
}

func mediaType(response *http.Response) string {
	media, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if err != nil {
		return strings.TrimSpace(response.Header.Get("Content-Type"))
	}
	return media
}
