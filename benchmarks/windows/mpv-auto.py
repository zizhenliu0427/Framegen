import argparse
import json
import os
import subprocess
import tempfile
import time
import uuid
from pathlib import Path


def run(video, provider):
    root = Path(__file__).resolve().parents[2]
    settings = json.loads((root / "output/windows/host-config.json").read_text(encoding="utf-8-sig"))
    folder = root / "native/windows"
    pipe = rf"\\.\pipe\framegen-test-{uuid.uuid4().hex}"
    env = dict(os.environ, FRAMEGEN_WINDOWS_DIR=str(folder), FRAMEGEN_VS_PLUGINS=settings["plugins"],
               FRAMEGEN_PROVIDER=provider, FRAMEGEN_MPV_MAX_FACTOR="2" if provider == "winFSR" else "4",
               FRAMEGEN_MPV_WORK_HEIGHT="1080", FRAMEGEN_MPV_SCRIPT=str(folder / "mpv.vpy"))
    with tempfile.TemporaryDirectory() as temp:
        log = Path(temp) / "mpv.log"
        args = [str(Path(settings["python"]).with_name("mpv.exe")), "--no-config", "--hwdec=no", "--audio=no",
                "--vo=gpu-next", "--gpu-api=d3d11", "--geometry=480x270", "--display-fps-override=120",
                "--window-minimized=yes", f"--script={folder.parent / 'mpv-auto.lua'}", f"--log-file={log}",
                f"--input-ipc-server={pipe}", "--", str(video.resolve())]
        process = subprocess.Popen(args, env=env)
        try:
            deadline = time.monotonic() + 20
            while True:
                try:
                    ipc = open(pipe, "r+b", buffering=0)
                    break
                except FileNotFoundError:
                    if time.monotonic() >= deadline or process.poll() is not None:
                        raise RuntimeError("mpv IPC did not start")
                    time.sleep(.1)
            with ipc:
                def command(*args):
                    ipc.write((json.dumps({"command":args, "request_id":1}) + "\n").encode())
                    while True:
                        reply = json.loads(ipc.readline())
                        if reply.get("request_id") == 1:
                            if reply["error"] != "success":
                                raise RuntimeError(reply["error"])
                            return reply.get("data")

                samples = []
                for speed, expected in [(1, 2 if provider == "winFSR" else 4), (2, 2), (4, 1), (1, 2 if provider == "winFSR" else 4)]:
                    command("set_property", "speed", speed)
                    if len(samples) == 3:
                        command("seek", 3, "absolute+exact")
                    deadline = time.monotonic() + 20
                    while time.monotonic() < deadline:
                        filters = [f for f in command("get_property", "vf") if f.get("label") == "framegen_auto"]
                        state = filters[0]["params"]["user-data"] if filters else "1x0"
                        if int(state.split("x")[0]) == expected:
                            pos = command("get_property", "time-pos")
                            time.sleep(.3)
                            if command("get_property", "time-pos") > pos:
                                samples.append(dict(speed=speed, selection=state, position=pos))
                                break
                        time.sleep(.1)
                    else:
                        raise RuntimeError(f"{provider} {speed=} expected {expected}x, got {state}\n{log.read_text(errors='replace')[-3500:]}")
                if "could not init VS" in log.read_text(errors="replace"):
                    raise RuntimeError("VapourSynth failed during playback")
                return samples
        finally:
            process.terminate()
            process.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("video", type=Path, help="At least 30 seconds of 30 fps video")
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    results = {p:run(args.video,p) for p in ("winVFG", "winDLSS", "winFSR")}
    args.report.write_text(json.dumps(results, indent=2) + "\n")
    print(results)
