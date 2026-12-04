"""Tests for scripts/pipeline/server.py — the pipeline as a service.

IMPORTANT: These tests encode what the CORRECT behaviour should be, determined
by human judgement — NOT by observing what the code currently does. If a test
fails, the CODE is wrong, not the test. Fix the implementation, not the test.

🛑 They drive a REAL server over a REAL socket, not the handler class directly.
Auth, routing and status codes are exactly the things a direct call would let
you get wrong while the test still passed, and this service's whole job is to
be the boundary between Harbour and a subprocess.

Run: pytest scripts/pipeline/tests/test_server.py -v
"""

import json
import os
import sys
from pathlib import Path
import threading
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import server as srv  # noqa: E402

TOKEN = "test-token-not-a-real-secret"


@pytest.fixture
def service(tmp_path, monkeypatch):
    """A running service with its work root in a temp directory."""
    monkeypatch.setenv(srv.TOKEN_ENV, TOKEN)
    monkeypatch.setenv(srv.WORK_ROOT_ENV, str(tmp_path / "work"))
    (tmp_path / "work").mkdir()

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), srv.Handler)
    # shutdown() waits out serve_forever's poll, half a second by default, so
    # every test paid that in teardown: most of this suite's wall clock.
    thread = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()
    httpd.server_close()


def call(base, path, method="GET", token=TOKEN, body=None):
    """Returns (status, parsed json). Never raises for an HTTP error status."""
    req = urllib.request.Request(f"{base}{path}", method=method)
    if token is not None:
        req.add_header("Authorization", f"Bearer {token}")
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req.add_header("Content-Type", "application/json")
        req.data = data
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8")
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, {"raw": raw}


class TestHealth:
    def test_health_needs_no_token(self, service):
        status, body = call(service, "/health", token=None)
        assert status == 200 and body["ok"] is True

    def test_health_names_the_stages(self, service):
        _, body = call(service, "/health", token=None)
        assert body["stages"] == srv.STAGE_ORDER


class TestAuthentication:
    """🛑 A container network is shared with other applications. Open is not an option."""

    def test_no_token_is_refused(self, service):
        status, _ = call(service, "/builds/abc", token=None)
        assert status == 401

    def test_a_wrong_token_is_refused(self, service):
        status, _ = call(service, "/builds/abc", token="wrong")
        assert status == 401

    def test_a_token_that_is_a_prefix_of_the_real_one_is_refused(self, service):
        status, _ = call(service, "/builds/abc", token=TOKEN[:-1])
        assert status == 401

    def test_a_non_ascii_token_is_refused_rather_than_crashing(self, service):
        # Header values arrive latin-1 decoded and hmac.compare_digest raises
        # TypeError on two non-ASCII str objects, so the token is compared as
        # bytes and a non-ASCII one answers 401.
        status, _ = call(service, "/builds/abc", token="\u00e9\u00e9\u00e9")
        assert status == 401

    def test_starting_a_stage_without_a_token_is_refused(self, service, tmp_path):
        status, _ = call(service, "/builds/abc/stages/derive", method="POST", token=None)
        assert status == 401

    def test_the_service_refuses_to_start_with_no_token_set(self, monkeypatch):
        # Starting open would be the worst possible default, so main() exits.
        monkeypatch.delenv(srv.TOKEN_ENV, raising=False)
        assert srv.main() == 2


class TestBuildIdSafety:
    """A build id becomes a directory name, so it is validated, not trusted."""

    @pytest.mark.parametrize("bad", ["..", "../etc", "a/b", "a b", "", "-lead", "a" * 65])
    def test_a_traversing_or_malformed_id_is_rejected(self, bad):
        assert not srv.BUILD_ID_RE.match(bad)

    @pytest.mark.parametrize("good", ["abc", "a1", "b7e2f0c4-3a11-4f5e-9c00-1d2e3f405060", "A_b-9"])
    def test_a_uuid_shaped_id_is_accepted(self, good):
        assert srv.BUILD_ID_RE.match(good)

    def test_a_traversing_path_does_not_reach_a_build(self, service):
        status, _ = call(service, "/builds/..%2f..%2fetc")
        assert status == 404


class TestStages:
    def test_an_unknown_stage_is_refused(self, service):
        status, body = call(service, "/builds/abc/stages/nonsense", method="POST")
        assert status == 404 and "no such stage" in body["error"]

    def test_a_stage_before_derive_is_refused_rather_than_run(self, service):
        # Without an issue directory there is no toc.json to work on, and a
        # stage that ran anyway would fail confusingly several steps later.
        status, body = call(service, "/builds/abc/stages/jats", method="POST")
        assert status == 409 and "derive" in body["error"]

    def test_pipe3_and_pipe4_are_one_stage(self):
        """🛑 Running pipe4 alone over already-extracted JATS silently loses
        references — the issue total stays the same because another article
        gains what one lost. The README says run them as a block, so the
        service cannot offer them separately."""
        assert "jats" in srv.STAGE_ORDER
        assert "citations" not in srv.STAGE_ORDER
        commands = srv.stage_commands("abc")["jats"]
        assert any("pipe3_generate_jats.py" in " ".join(c) for c in commands)
        assert any("pipe4_extract_citations.py" in " ".join(c) for c in commands)

    def test_the_stage_order_matches_the_pipeline_readme(self):
        assert srv.STAGE_ORDER == ["derive", "validate", "split", "extract", "jats", "crossref", "galleys"]


class TestTheLockIsNeverLost:
    """🛑 The bug that wedged the service, and the only one that needed a restart.

    The 409 "derive has not run" path returned while still holding the single
    build lock, so ONE out-of-order click made every later request answer
    409 {"error": "another build is running", "running": {}} for the life of the
    process — and the recovery was `docker restart`, i.e. a developer with a
    terminal, the exact dependency this feature exists to remove.
    """

    def test_a_refused_stage_does_not_wedge_the_next_one(self, service):
        first, body = call(service, "/builds/abc/stages/jats", method="POST")
        assert first == 409 and "derive" in body["error"]

        # The tell was the EMPTY running map: nothing was running, the lock was
        # simply gone.
        second, body2 = call(service, "/builds/abc/stages/split", method="POST")
        assert second == 409, body2
        assert "another build is running" not in body2.get("error", ""), (
            "the lock leaked: a second request is being refused as though a build were running"
        )

    def test_a_different_build_can_still_start_afterwards(self, service):
        call(service, "/builds/abc/stages/jats", method="POST")
        status, body = call(service, "/builds/zzz/stages/jats", method="POST")
        assert status == 409 and "another build is running" not in body.get("error", "")

    def test_many_refusals_in_a_row_leave_it_usable(self, service):
        for _ in range(5):
            call(service, "/builds/abc/stages/split", method="POST")
        status, body = call(service, "/builds/abc/stages/split", method="POST")
        assert "another build is running" not in body.get("error", "")


class TestPrepare:
    """The pipeline creates the build directory; the app must not."""

    def test_prepare_creates_the_corpus_layout(self, service):
        status, body = call(service, "/builds/abc/prepare", method="POST")
        assert status == 200 and body["ok"] is True
        assert (srv.build_dir("abc") / "input").is_dir()
        assert (srv.build_dir("abc") / "output").is_dir()

    def test_prepare_needs_a_token(self, service):
        status, _ = call(service, "/builds/abc/prepare", method="POST", token=None)
        assert status == 401

    def test_prepare_is_idempotent(self, service):
        call(service, "/builds/abc/prepare", method="POST")
        status, _ = call(service, "/builds/abc/prepare", method="POST")
        assert status == 200


class TestStatus:
    def test_an_unknown_build_reports_empty_rather_than_failing(self, service):
        status, body = call(service, "/builds/never-seen")
        assert status == 200 and body["stages"] == {}

    def test_status_survives_being_written_and_read(self, service, monkeypatch, tmp_path):
        srv.write_status("abc", {"buildId": "abc", "stages": {"derive": {"state": "ok"}}})
        status, body = call(service, "/builds/abc")
        assert status == 200 and body["stages"]["derive"]["state"] == "ok"

    def test_status_is_replaced_whole_so_a_reader_never_sees_half_a_file(self, service):
        srv.write_status("abc", {"buildId": "abc", "stages": {}})
        assert not (srv.build_dir("abc") / "status.json.tmp").exists()


class TestToc:
    def test_reading_a_toc_before_derive_is_a_404(self, service):
        status, _ = call(service, "/builds/abc/toc")
        assert status == 404

    def test_putting_a_toc_before_derive_is_refused(self, service):
        status, body = call(service, "/builds/abc/toc", method="PUT", body={"volume": 37})
        assert status == 409 and "derive" in body["error"]

    def test_an_invalid_toc_is_rejected_and_does_not_replace_the_good_one(self, service):
        issue = srv.build_dir("abc") / "output" / "37.2"
        issue.mkdir(parents=True)
        good = {"volume": 37, "issue": 2, "date": "July 2026", "articles": []}
        (issue / "toc.json").write_text(json.dumps(good))

        # Missing every required article field.
        bad = {"volume": 37, "issue": 2, "date": "July 2026",
               "articles": [{"title": "no pages, no section, no authors"}]}
        status, body = call(service, "/builds/abc/toc", method="PUT", body=bad)

        assert status == 422, body
        assert json.loads((issue / "toc.json").read_text()) == good
        assert not (issue / "toc.candidate.json").exists()

    def test_a_valid_toc_is_kept(self, service):
        issue = srv.build_dir("abc") / "output" / "37.2"
        issue.mkdir(parents=True)
        (issue / "toc.json").write_text(json.dumps({"volume": 37, "issue": 2, "date": "July 2026", "articles": []}))
        good = {
            "volume": 37, "issue": 2, "date": "July 2026",
            "articles": [{
                "title": "Editorial", "authors": "Sabine du Pont", "section": "Editorial",
                "pdf_page_start": 4, "pdf_page_end": 8,
            }],
        }
        status, _ = call(service, "/builds/abc/toc", method="PUT", body=good)
        assert status == 200
        assert json.loads((issue / "toc.json").read_text())["articles"][0]["title"] == "Editorial"


class TestTheStagesAreTheReadmesCommands:
    """The service must not become a second implementation of the pipeline."""

    def test_derive_writes_into_the_corpus_rather_than_a_path_it_invents(self):
        # 🛑 The issue directory's name is not known until the cover is read,
        # so derive_toc works it out. An earlier version had the service guess
        # a "pending" directory, which failed because nothing created it.
        argv = " ".join(srv.stage_commands("abc")["derive"][0])
        assert "--into-corpus" in argv
        assert "pending" not in argv

    def test_the_split_driver_is_told_which_interpreter_to_use(self):
        # split_issue.sh shells out to Python itself and defaults to a .venv,
        # which a container image has no reason to have.
        assert "HARBOUR_PIPELINE_PYTHON" in (Path(srv.PIPELINE_DIR) / "server.py").read_text()
        driver = (Path(srv.PIPELINE_DIR) / "split_pipeline" / "split_issue.sh").read_text()
        assert "HARBOUR_PIPELINE_PYTHON" in driver

    def test_no_stage_command_is_empty(self):
        for stage in srv.STAGE_ORDER:
            commands = srv.stage_commands("abc")[stage]
            assert commands, f"{stage} runs nothing"
            for argv in commands:
                assert argv[0], f"{stage} has a command with no program"


class TestRegistry:
    def test_the_registry_is_copied_into_a_build_not_shared(self, service, tmp_path, monkeypatch):
        """A build must not edit the office's registry behind their back.

        split4 writes back to authors.json as new authors are published, so a
        mounted registry would be modified by a build nobody has reviewed yet.
        """
        source = tmp_path / "authors.json"
        source.write_text(json.dumps({"Ada Lovelace": {"articles": 1, "variants": []}}))
        monkeypatch.setenv(srv.REGISTRY_SOURCE_ENV, str(source))

        srv.prepare_build("abc")
        copied = srv.build_dir("abc") / "authors.json"
        assert copied.is_file()

        copied.write_text(json.dumps({"Someone Else": {"articles": 1, "variants": []}}))
        assert "Ada Lovelace" in source.read_text()

    def test_a_build_directory_is_laid_out_as_a_corpus(self, service):
        root = srv.prepare_build("abc")
        assert (root / "input").is_dir() and (root / "output").is_dir()
