"""Tests for whisper-server's HTTP contract (POST /inference).

Two families, in the same file because they share the client under test:

- Unmarked tests: hit a local HTTP server, in the same process, that this
  file starts and stops itself (`stub_server` fixture). They verify how
  `whisper_contract.client` interprets network responses/errors — the kind
  of thing a real whisper-server wouldn't let you provoke on demand
  (malformed JSON, a missing `text` field, a closed port). Always run,
  whether the real server is up or not.
- `@pytest.mark.live` tests: hit the real `whisper-server` binary at
  `server_url` and verify its real contract (inference, silence, mutex,
  invalid body). NEVER skipped: if the server doesn't respond they fail
  through the session-scoped `_server_reachable` fixture (see conftest.py),
  with the exact command to start it.

To deselect only the second family: `pytest -m "not live"`.
"""

from __future__ import annotations

import json
import socket
import threading
from collections.abc import Generator, Iterable
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import requests

from whisper_contract.client import (
    EDGE_MARKERS,
    TranscribeHttpError,
    server_alive,
    transcribe,
)
from whisper_contract.wav import encode_wav16

# --------------------------------------------------------------------- stub

_StubResponse = tuple[int, bytes]


class _StubServer:
    """Minimal wrapper over `ThreadingHTTPServer`: a path -> response dict.

    Only exists to put `whisper_contract.client` in front of HTTP responses
    that a real whisper-server would never produce on demand (truncated
    JSON, a 5xx, a missing `text`) — it doesn't simulate inference, and it's
    not a stand-in for the real contract, which stays verified only by the
    `live` tests.
    """

    def __init__(self) -> None:
        self.responses: dict[str, _StubResponse] = {}
        handler = self._make_handler()
        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    @property
    def base_url(self) -> str:
        host, port = self._httpd.server_address[:2]
        return f"http://{host}:{port}"

    def _make_handler(self) -> type[BaseHTTPRequestHandler]:
        responses = self.responses

        class Handler(BaseHTTPRequestHandler):
            def _respond(self) -> None:
                status, body = responses.get(self.path, (200, b"{}"))
                # A multipart POST body must be consumed, or the test-side
                # HTTP client is left waiting for the connection to close.
                length = int(self.headers.get("Content-Length", 0))
                self.rfile.read(length)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:  # name required by BaseHTTPRequestHandler
                self._respond()

            def do_POST(self) -> None:  # name required by BaseHTTPRequestHandler
                self._respond()

            def log_message(self, log_format: str, *args: object) -> None:
                pass  # silences the default access log on the test run's stderr

        return Handler

    def set_response(self, path: str, status: int, body: bytes) -> None:
        self.responses[path] = (status, body)

    def shutdown(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=5)


@pytest.fixture
def stub_server() -> Generator[_StubServer]:
    server = _StubServer()
    try:
        yield server
    finally:
        server.shutdown()


def _closed_port_url() -> str:
    """URL of a local port that's free but has nothing listening: connection refused on demand."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return f"http://127.0.0.1:{port}"


# ---------------------------------------------------------- non-live tests


def test_server_alive_true_on_any_http_status(stub_server: _StubServer) -> None:
    stub_server.set_response("/", 404, b"not found")

    assert server_alive(stub_server.base_url) is True


def test_server_alive_false_when_connection_refused() -> None:
    assert server_alive(_closed_port_url()) is False


def test_transcribe_extracts_and_trims_text_field(stub_server: _StubServer) -> None:
    stub_server.set_response("/inference", 200, json.dumps({"text": "  ciao mondo  "}).encode())

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == "ciao mondo"


def test_transcribe_strips_different_marker_types_at_each_edge(stub_server: _StubServer) -> None:
    payload = {"text": "[BLANK_AUDIO] Ciao a tutti (rumore)"}
    stub_server.set_response("/inference", 200, json.dumps(payload).encode())

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == "Ciao a tutti"


def test_transcribe_strips_same_type_brackets_flanking_speech(stub_server: _StubServer) -> None:
    """Adversarial case cited by `client.py`'s docstring next to `_MARKER_SOURCE`:

    two markers of the SAME type at both edges, not one per edge like in the
    test above. It's the only case where a greedy `.*` in place of the
    negated character class `[^\\[\\]]*` would wipe out the entire string,
    speech included: this demonstrates that with the negated class, the
    speech in the middle survives.
    """
    payload = {"text": "[BLANK_AUDIO] Ciao a tutti [BLANK_AUDIO]"}
    stub_server.set_response("/inference", 200, json.dumps(payload).encode())

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == "Ciao a tutti"


def test_transcribe_strips_same_type_parens_flanking_speech(stub_server: _StubServer) -> None:
    """Same adversarial case as the previous test, with `()` markers instead of `[]`."""
    payload = {"text": "(rumore) Ciao a tutti (rumore)"}
    stub_server.set_response("/inference", 200, json.dumps(payload).encode())

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == "Ciao a tutti"


def test_transcribe_leaves_a_marker_in_mid_sentence_alone(stub_server: _StubServer) -> None:
    """The `^`/`$` anchoring in `EDGE_MARKERS` is the contract, not a detail.

    Only the edges get cleaned up: a marker mid-sentence is part of the
    transcribed speech and must be delivered intact. Without this case,
    removing the anchors from the regex wouldn't break anything — it's the
    same oracle as the `tests/unit/client.test.ts` test "a marker in the
    middle of the sentence is NOT touched".
    """
    payload = {"text": "[BLANK_AUDIO] ciao [x] a tutti (rumore)"}
    stub_server.set_response("/inference", 200, json.dumps(payload).encode())

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == "ciao [x] a tutti"


def test_transcribe_on_pure_marker_yields_empty_string(stub_server: _StubServer) -> None:
    stub_server.set_response("/inference", 200, json.dumps({"text": "[BLANK_AUDIO]"}).encode())

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == ""


def test_transcribe_missing_text_field_yields_empty_string(stub_server: _StubServer) -> None:
    stub_server.set_response("/inference", 200, b'{"other": 1}')

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == ""


def test_transcribe_non_string_text_field_yields_empty_string(stub_server: _StubServer) -> None:
    stub_server.set_response("/inference", 200, b'{"text": 42}')

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == ""


def test_transcribe_malformed_json_yields_empty_string(stub_server: _StubServer) -> None:
    stub_server.set_response("/inference", 200, b"{not json")

    result = transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert result.text == ""


def test_transcribe_raises_on_non_2xx_with_status_and_body(stub_server: _StubServer) -> None:
    stub_server.set_response("/inference", 500, b"internal error")

    with pytest.raises(TranscribeHttpError) as excinfo:
        transcribe(stub_server.base_url, encode_wav16([0.0], 16000))

    assert excinfo.value.status == 500
    assert excinfo.value.body == "internal error"
    assert "500" in str(excinfo.value)


def test_transcribe_propagates_connection_error_when_server_down() -> None:
    with pytest.raises(requests.exceptions.ConnectionError):
        transcribe(_closed_port_url(), encode_wav16([0.0], 16000))


# -------------------------------------------------------------- live tests


@pytest.mark.live
@pytest.mark.usefixtures("_server_reachable")
def test_live_root_endpoint_reports_alive(server_url: str) -> None:
    assert server_alive(server_url) is True


@pytest.mark.live
@pytest.mark.usefixtures("_server_reachable")
def test_live_real_speech_transcribes_to_non_empty_text(
    server_url: str, sample_wav_path: str
) -> None:
    with open(sample_wav_path, "rb") as f:
        wav_bytes = f.read()

    result = transcribe(server_url, wav_bytes)

    assert result.text.strip() != ""


@pytest.mark.live
@pytest.mark.usefixtures("_server_reachable")
def test_live_silence_does_not_crash_and_yields_a_string(server_url: str) -> None:
    """Real silence (zeros, not just below the RMS threshold) must never fail the request.

    We don't assume the text comes back empty: verified empirically on this
    machine (large-v3-turbo, `temperature=0.0`/`temperature_inc=0.2`, no
    `--vad`), whisper-server reproducibly hallucinates a coherent Italian
    sentence ("Grazie a tutti.") on a second of pure zeros, instead of
    returning an empty string or a `[...]`/`(...)` marker. This isn't a bug
    in the Python client or in `client.ts`: it's exactly why the real
    invariant against silence lives client-side, in `segmenter.ts`'s RMS VAD
    (CLAUDE.md, "Silence sends nothing") — the server must NEVER be queried
    during silence; it can't be asked to recognize it itself.
    This only verifies that the HTTP contract stays the expected one (200,
    JSON with a `text` string) whatever the model decides to hallucinate.
    """
    silent_pcm: Iterable[float] = [0.0] * 16000
    wav_bytes = encode_wav16(list(silent_pcm), 16000)

    result = transcribe(server_url, wav_bytes)

    # Whatever the model produced, it must have already gone through the same
    # trim + marker filtering as a real transcription: no space at the edges,
    # no leftover marker — the pipeline ran all the way through.
    assert result.text == result.text.strip()
    assert not EDGE_MARKERS.search(result.text)


@pytest.mark.live
@pytest.mark.usefixtures("_server_reachable")
def test_live_server_serializes_concurrent_requests(server_url: str, sample_wav_path: str) -> None:
    """Documents the mutex: two requests in parallel, both succeed.

    Doesn't time the serialization with a stopwatch (fragile): it only
    demonstrates that whisper-server doesn't let them collide (crash,
    truncated response) when they arrive together — something a
    concurrency-1 queue on the client side couldn't verify by itself.
    """
    with open(sample_wav_path, "rb") as f:
        wav_bytes = f.read()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(transcribe, server_url, wav_bytes) for _ in range(2)]
        results = [future.result(timeout=120) for future in futures]

    assert all(r.text.strip() != "" for r in results)


@pytest.mark.live
@pytest.mark.usefixtures("_server_reachable")
def test_live_garbage_body_rejected_without_hanging(server_url: str) -> None:
    files = {"file": ("audio.wav", "questo non è un file WAV".encode(), "audio/wav")}
    data = {
        "temperature": "0.0",
        "temperature_inc": "0.2",
        "response_format": "json",
        "language": "it",
    }

    try:
        response = requests.post(f"{server_url}/inference", files=files, data=data, timeout=15)
    except requests.exceptions.Timeout:
        pytest.fail(
            "whisper-server hung on an invalid body instead of rejecting it "
            "(timeout after 15s) — the request should have gotten an error, not hung."
        )

    assert response.status_code != 200
