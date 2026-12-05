"""Measure the pi-service CSV reconciliation workload through dsh-durable and CubeSandbox."""

import argparse
import base64
import concurrent.futures
import csv
import hashlib
import io
import json
import math
import os
import pathlib
import random
import re
import secrets
import signal
import statistics
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

CUBE = "http://127.0.0.1:3000"
TEMPLATE = "tpl-144f6f8793524a27b337ef3c"
MODEL = "deepseek-flash"
ORDERS = 40000
MIB = 1024 ** 2
CGROUP = pathlib.Path("/sys/fs/cgroup")
TAG = "dsh_durable_bench_run"
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))
ENVD_HEADERS = {"Authorization": "Basic " + base64.b64encode(b"user:").decode()}
PROFILE = "packages/experimental/durable/tests/benchmark/profile.overlay.yml"
INDEXED_PROFILE = "packages/experimental/durable/tests/benchmark/reconciliation.overlay.yml"
TYPED_RECONCILIATION_PROFILE = "packages/experimental/durable/tests/benchmark/typed-reconciliation.overlay.yml"
PROMPT = """请帮我核对这次导出的订单和回款。原始文件已经上传到 /workspace/orders.csv 和 /workspace/payments.csv。
先用工具看一下两个文件的表头，再用 bash 和 Python 标准库逐行读取全部数据，按 order_id 对账。
orders.csv 的 order_cents 是应收（整数分），payments.csv 的 payment_cents 是实收（整数分），订单号唯一。没有对应回款记录的标记 missing；有回款但金额不同的标记 mismatch。
请把汇总写到 /tmp/reconciliation.json（JSON 对象，数值均为整数，字段严格为 order_count, payment_count, order_total_cents, payment_total_cents, missing_payments, amount_mismatches）。
把每笔异常写到 /tmp/exceptions.csv，表头为 order_id,reason,order_cents,payment_cents，未回款的 payment_cents 写 0。保留原始文件。
用工具回读验证输出汇总和异常行数后，告诉我结果与这两个文件的位置。"""


def files_for(index, seed, nonce):
    rng = random.Random(int(seed, 16) + index)
    cohort = (index - 1) % 10 + 1
    orders, payments = io.StringIO(), io.StringIO()
    a, b = csv.writer(orders), csv.writer(payments)
    a.writerow(("order_id", "region", "order_cents", "order_date"))
    b.writerow(("order_id", "payment_cents"))
    exceptions = {}
    gross = received = paid = 0
    for i in range(1, ORDERS + 1):
        order_id = f"{nonce}-{i:06}"
        amount = rng.randint(500, 400000)
        a.writerow((order_id, ("north", "south", "west", "east")[i % 4], amount, f"2026-11-{1+i%30:02}"))
        gross += amount
        if i % (19 + cohort) == 0:
            exceptions[order_id] = ("missing", amount, 0)
            continue
        payment = amount - (i % 40 + 1) if i % (67 + cohort) == 0 else amount
        b.writerow((order_id, payment))
        received += payment
        paid += 1
        if payment != amount:
            exceptions[order_id] = ("mismatch", amount, payment)
    expected = dict(order_count=ORDERS, payment_count=paid, order_total_cents=gross, payment_total_cents=received,
                    missing_payments=sum(row[0] == "missing" for row in exceptions.values()),
                    amount_mismatches=sum(row[0] == "mismatch" for row in exceptions.values()))
    return {"orders.csv": orders.getvalue().encode(), "payments.csv": payments.getvalue().encode()}, expected, exceptions


def connect(url, method="GET", headers=None, data=None, timeout=15):
    if isinstance(data, dict):
        headers = {**(headers or {}), "Content-Type": "application/json"}
        data = json.dumps(data, ensure_ascii=False).encode()
    return OPENER.open(urllib.request.Request(url, headers=headers or {}, method=method, data=data), timeout=timeout)


def request(url, **kwargs):
    with connect(url, **kwargs) as response:
        return response.read()


def upload(base, filename, content):
    boundary = secrets.token_hex(16)
    form = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            'Content-Type: text/csv\r\n\r\n').encode() + content + f"\r\n--{boundary}--\r\n".encode()
    query = urllib.parse.urlencode(dict(path=f"/workspace/{filename}", username="user"))
    request(base + "/files?" + query, method="POST", data=form, timeout=60,
            headers={**ENVD_HEADERS, "Content-Type": "multipart/form-data; boundary=" + boundary})


def sql(container, statement):
    result = subprocess.run(["docker", "exec", container, "psql", "-U", "durable", "-d", "durable", "-XqAt",
                             "-v", "ON_ERROR_STOP=1", "-c", statement], text=True, capture_output=True, timeout=30)
    if result.returncode:
        raise RuntimeError(f"PostgreSQL benchmark query failed ({result.returncode})")
    return result.stdout.strip()


def parallel(fn, rows):
    if rows:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(rows)) as pool:
            list(pool.map(fn, rows))


def cgroup(pid):
    try:
        line = next(s for s in pathlib.Path(f"/proc/{pid}/cgroup").read_text().splitlines() if s.startswith("0::"))
        return CGROUP / line[3:].lstrip("/")
    except (OSError, StopIteration):
        return None


def memory(path, field="memory.current"):
    try:
        return int((path / field).read_text()) / MIB
    except (OSError, ValueError):
        return 0.0


def cpu(path):
    try:
        return int(dict(line.split() for line in (path / "cpu.stat").read_text().splitlines())["usage_usec"])
    except (OSError, KeyError, ValueError):
        return 0


def proc_metrics(pid):
    try:
        proc = pathlib.Path(f"/proc/{pid}")
        stat = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        used = int((int(stat[11]) + int(stat[12])) * 1_000_000 / os.sysconf("SC_CLK_TCK"))
        rss = next(int(line.split()[1]) for line in (proc / "status").read_text().splitlines() if line.startswith("VmRSS:"))
        return rss / 1024, used
    except (OSError, ValueError, IndexError, StopIteration):
        return 0.0, 0


def shim_processes(ids):
    found = {}
    if not ids:
        return found
    for proc in pathlib.Path("/proc").glob("[0-9]*"):
        try:
            if not (proc / "comm").read_text().startswith("containerd-shim"):
                continue
            cmd = (proc / "cmdline").read_bytes().split(b"\0")
            if b"containerd-shim-cube-rs" in cmd[0] and b"-id" in cmd:
                identifier = cmd[cmd.index(b"-id") + 1].decode()
                if identifier in ids:
                    found[identifier] = int(proc.name)
        except (OSError, UnicodeError, ValueError, IndexError):
            continue
    return found


def collect(processes, pg_group, users, samples, stop, start):
    parent = CGROUP / "cube_sandbox"
    last_host = last_metrics = None
    last_time = time.monotonic()
    last_box_cpu = {}
    shims = {}
    while not stop.is_set():
        stamp = time.monotonic()
        ticks = list(map(int, pathlib.Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
        host_cpu = None
        if last_host is not None:
            diff = [value - old for value, old in zip(ticks, last_host)]
            host_cpu = 100 * (sum(diff) - diff[3] - diff[4]) / max(1, sum(diff))
        host_mem = dict(line.split(":", 1) for line in pathlib.Path("/proc/meminfo").read_text().splitlines())
        ids = {user["sandbox"]: user["index"] for user in users if user.get("sandbox") and not user.get("deleted")}
        shims.update(shim_processes(ids.keys() - shims.keys()))
        boxes, box_cpu = {}, {}
        shim_rss = 0.0
        for identifier, index in ids.items():
            pid = shims.get(identifier)
            if pid and (group := cgroup(pid)) is not None and (current := memory(group)) > 0:
                boxes[str(index)] = [round(current, 3), round(memory(group, "memory.peak"), 3)]
                shim_rss += proc_metrics(pid)[0]
                box_cpu[identifier] = cpu(group)
        service = {role: proc_metrics(process.pid) for role, process in processes.items() if process.poll() is None}
        rss = sum(item[0] for item in service.values())
        metrics = {"postgres": cpu(pg_group), "cube_parent": cpu(parent), **{role: values[1] for role, values in service.items()}}
        scale = max(stamp - last_time, .001) * 1_000_000
        rates = {name: max(0, value - last_metrics[name]) / scale if last_metrics and name in last_metrics else 0
                 for name, value in metrics.items()}
        boxes_total = sum(item[0] for item in boxes.values())
        samples.append(dict(sec=round(stamp - start, 4), host_cpu_pct=host_cpu,
                            host_avail_mib=int(host_mem["MemAvailable"].split()[0]) / 1024,
                            service_rss_mib=rss, api_rss_mib=service.get("api", (0, 0))[0],
                            worker_rss_mib=service.get("worker", (0, 0))[0],
                            service_cpu=rates.get("api", 0) + rates.get("worker", 0),
                            pg_mib=memory(pg_group), pg_cpu=rates["postgres"], cube_parent_mib=memory(parent),
                            cube_parent_cpu=rates["cube_parent"], cube_mib=boxes_total,
                            cube_cpu=sum(max(0, value - last_box_cpu[key]) for key, value in box_cpu.items()
                                         if key in last_box_cpu) / scale,
                            agent_and_cube_mib=rss + boxes_total, shim_rss_mib=shim_rss,
                            sandbox_count=len(boxes), sandbox_mem=boxes))
        last_time, last_host, last_metrics, last_box_cpu = stamp, ticks, metrics, box_cpu
        stop.wait(max(0, .5 - (time.monotonic() - stamp)))


def quantile(values, q):
    return sorted(values)[math.ceil(len(values) * q) - 1] if values else None


def summarize(users, phases, samples):
    good = [user for user in users if user.get("ok")]
    work = [sample for sample in samples if phases.get("provisioning", 0) <= sample["sec"] < phases.get("cleanup", math.inf)]
    baseline = [sample["cube_parent_mib"] for sample in samples if sample["sec"] < phases.get("provisioning", 0)]
    peak = max(work, key=lambda sample: sample["agent_and_cube_mib"], default={})
    total = [user["verified_sec"] - user["begin_sec"] for user in good]
    execution = [user["done_sec"] - user["sent_sec"] for user in good]
    dispatch = [user["dispatch_ms"] for user in users if user.get("dispatch_ms") is not None]
    admission = [1000 * (user["ack_sec"] - user["sent_sec"]) for user in users if "ack_sec" in user]
    metric_peak = lambda name: max((sample[name] for sample in work if sample[name] is not None), default=None)
    return dict(successes=len(good), users=len(users), input_bytes=sum(user["input_bytes"] for user in users),
                input_rows=sum(ORDERS + user["payment_rows"] for user in users),
                prep_wall_s=(phases["ready"] - phases["provisioning"] if "ready" in phases else None),
                first_to_last_verified_s=(max(user["verified_sec"] for user in good) - min(user["begin_sec"] for user in good) if good else None),
                total_p50_s=quantile(total, .5), total_p95_s=quantile(total, .95), total_max_s=max(total, default=None),
                execute_p50_s=quantile(execution, .5), execute_p95_s=quantile(execution, .95),
                dispatch_p95_ms=quantile(dispatch, .95), ack_p95_ms=quantile(admission, .95),
                counted_tools=sum(user.get("tool_calls", 0) for user in users),
                tool_errors=sum(user.get("tool_errors", 0) for user in users),
                steps_with_usage=sum(user.get("steps_with_usage", 0) for user in users),
                tokens=sum(user.get("tokens", 0) for user in users),
                cross_tenant_nonce=sum(bool(user.get("foreign_nonce")) for user in users),
                max_sandboxes=metric_peak("sandbox_count"), peak_host_cpu_pct=metric_peak("host_cpu_pct"),
                peak_service_cpu_cores=metric_peak("service_cpu"), peak_service_rss_mib=metric_peak("service_rss_mib"),
                peak_api_rss_mib=metric_peak("api_rss_mib"), peak_worker_rss_mib=metric_peak("worker_rss_mib"),
                peak_sandbox_cpu_cores=metric_peak("cube_cpu"), peak_sandbox_cgroup_mib=metric_peak("cube_mib"),
                peak_agent_and_sandbox_mib=peak.get("agent_and_cube_mib"),
                sandbox_at_combined_peak_mib=peak.get("cube_mib"), service_at_combined_peak_mib=peak.get("service_rss_mib"),
                peak_shim_rss_mib=metric_peak("shim_rss_mib"), peak_pg_mib=metric_peak("pg_mib"),
                peak_pg_cpu_cores=metric_peak("pg_cpu"), cube_parent_increment_mib=(metric_peak("cube_parent_mib") - statistics.median(baseline)
                                                                                  if baseline and work else None))


def read_usage(event):
    usage = event.get("data", {}).get("usage") or {}
    counters = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")
    return usage.get("totalTokens", sum(usage.get(counter, 0) for counter in counters))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--users", type=int, choices=(1, 10, 100), required=True)
    parser.add_argument("--seed", required=True)
    parser.add_argument("--out", type=pathlib.Path, required=True)
    parser.add_argument("--repo", type=pathlib.Path, required=True)
    parser.add_argument("--pg-container", required=True)
    parser.add_argument("--slots", type=int)
    parser.add_argument("--indices", help="Comma-separated user indices from the seeded 10/100-user corpus")
    capture = parser.add_mutually_exclusive_group()
    capture.add_argument("--capture-slow-commands", action="store_true", help="Profile guest CPU and retain slow synthetic bash commands")
    capture.add_argument("--capture-all-bash-commands", action="store_true", help="Profile guest CPU and retain all commands for selected synthetic users")
    workflow = parser.add_mutually_exclusive_group()
    workflow.add_argument("--indexed-reconciliation", action="store_true", help="Guide the model to index IDs once and verify in the same script")
    workflow.add_argument("--reconciliation-tool", action="store_true", help="Use a single sandbox tool to run and verify the reconciliation")
    parser.add_argument("--model-env", type=pathlib.Path, default=pathlib.Path("/data/pi-service/model.env"))
    args = parser.parse_args()
    try:
        indices = [int(item) for item in args.indices.split(",")] if args.indices else list(range(1, args.users + 1))
    except ValueError:
        parser.error("expected comma-separated integer indices")
    if not indices or len(set(indices)) != len(indices) or any(index < 1 or index > args.users for index in indices):
        parser.error("indices must be unique and within the seeded corpus")
    slots = len(indices) if args.slots is None else args.slots
    if not 1 <= slots <= len(indices) or not re.fullmatch(r"[0-9a-fA-F]{1,24}", args.seed):
        parser.error("expected positive slots no greater than selected users and a hexadecimal seed")
    database_url = os.environ["DSH_DURABLE_TEST_DATABASE_URL"]
    cube_key = pathlib.Path("/data/pi-service/cube-api-key").read_text().strip()
    token_headers = {"X-API-Key": cube_key}
    run_id = secrets.token_hex(6)
    schema = f"dsh_bench_{run_id}"
    parts = urllib.parse.urlsplit(database_url)
    query = dict(urllib.parse.parse_qsl(parts.query, keep_blank_values=True))
    query["options"] = f"-c search_path={schema}"
    database_url = urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query)))
    users = [dict(index=i, owner=f"bench-{i:03d}", nonce=secrets.token_hex(8), key=secrets.token_hex(32))
             for i in indices]
    for user in users:
        files, expected, exceptions = files_for(user["index"], args.seed, user["nonce"])
        user.update(files=files, expected=expected, exceptions=exceptions,
                    input_bytes=sum(map(len, files.values())), payment_rows=expected["payment_count"])
    secret_values = [cube_key, database_url, urllib.parse.unquote(parts.password or ""), *(user["key"] for user in users)]
    if (provider_key := os.environ.get("DEEPSEEK_API_KEY")):
        secret_values.append(provider_key)
    for line in args.model_env.read_text().splitlines():
        content = line.removeprefix("export ").strip()
        key, separator, value = content.partition("=")
        if separator and key.strip() == "DEEPSEEK_API_KEY":
            secret_values.append(value.strip().strip("\"'"))
    secret_values.extend(user["nonce"] for user in users)
    start = time.monotonic()
    samples, phases, children = [], {}, {}
    stop = threading.Event()
    origin = None
    monitor = None
    failure = None
    schema_created = False
    remaining = None
    pg_backends = None
    report_ok = False
    args.out.parent.mkdir(parents=True, exist_ok=True)

    def elapsed():
        return round(time.monotonic() - start, 4)

    def mark(phase):
        phases[phase] = elapsed()
        print(f"{phases[phase]:8.3f}s {phase}", flush=True)

    def redact(text, limit=300):
        for value in filter(None, secret_values):
            text = str(text).replace(value, "[redacted]")
        return str(text)[:limit]

    def describe(error):
        return redact(f"{type(error).__name__}: {error}")

    def diagnostic_tail(log):
        if not log.is_file():
            return []
        with log.open("rb") as handle:
            handle.seek(max(handle.seek(0, 2) - 12_000, 0))
            lines = handle.read().decode(errors="replace").splitlines()
        blocked = re.compile(r"authorization|(?:api|access)[ _-]?key|password|postgres(?:ql)?://|bearer|secret", re.I)
        return [redact(line) for line in lines[-24:] if not blocked.search(line)]

    def traces(path):
        owners = {user["owner"]: user for user in users}
        keys = {"BENCH_CLAIM": "claim_trace", "BENCH_MODEL": "model_trace", "BENCH_TOOL": "tool_trace"}
        if not path.is_file():
            return
        for line in path.read_text(errors="replace").splitlines():
            prefix, _, payload = line.partition(" ")
            if prefix not in keys:
                continue
            event = json.loads(payload)
            if user := owners.get(event.pop("owner")):
                if "command" in event:
                    event["command"] = redact(event["command"], 65536)
                user.setdefault(keys[prefix], []).append(event)

    def start_role(role, sandbox_file, temp):
        command = ["node"]
        if role == "worker":
            command += [f"--env-file={args.model_env}"]
        command += ["--import", "tsx/esm", "apps/cli/src/bin.ts", "--profile", "sdk-minimal", "--patch", PROFILE]
        if args.indexed_reconciliation:
            command += ["--patch", INDEXED_PROFILE]
        if args.reconciliation_tool:
            command += ["--patch", TYPED_RECONCILIATION_PROFILE]
        role_env = dict(os.environ, DSH_HOME=str(temp / "dsh-home"), DSH_DURABLE_ROLE=role,
                        DSH_DURABLE_PORT="0", DSH_DURABLE_DATABASE_URL=database_url,
                        DSH_DURABLE_BENCH_SLOTS=str(slots), DSH_DURABLE_BENCH_SANDBOXES=str(sandbox_file),
                        DSH_DURABLE_BENCH_TRACE="1",
                        DSH_DURABLE_BENCH_PROFILE_GUEST="1" if args.capture_slow_commands or args.capture_all_bash_commands else "0",
                        DSH_DURABLE_BENCH_CAPTURE_ALL_BASH="1" if args.capture_all_bash_commands else "0",
                        DSH_DURABLE_BENCH_RECONCILIATION_TOOL="1" if args.reconciliation_tool else "0",
                        DSH_DURABLE_PRINCIPALS=json.dumps({user["owner"]: hashlib.sha256(user["key"].encode()).hexdigest()
                                                          for user in users}))
        no_proxy = ",".join(filter(None, (role_env.get("NO_PROXY"), role_env.get("no_proxy"), "127.0.0.1,localhost,.cube.app")))
        role_env.update(NO_PROXY=no_proxy, no_proxy=no_proxy)
        for secret in ("DSH_DURABLE_TEST_DATABASE_URL", "DEEPSEEK_API_KEY"):
            role_env.pop(secret, None)
        log = temp / f"{role}.log"
        with log.open("w") as handle:
            child = children[role] = subprocess.Popen(command, cwd=args.repo, env=role_env, stdout=handle, stderr=handle)
        readiness = r"dsh-durable: Listening on 127\.0\.0\.1:(\d+)" if role == "api" else r"dsh-durable benchmark: worker ready"
        until = time.monotonic() + 45
        while time.monotonic() < until:
            if match := re.search(readiness, log.read_text(errors="replace")):
                return int(match[1]) if role == "api" else None
            if child.poll() is not None:
                break
            time.sleep(.05)
        raise RuntimeError(f"{role} did not become ready: {diagnostic_tail(log)[-3:]}")

    def prepare(user, barrier):
        try:
            barrier.wait(15)
            user["begin_sec"] = elapsed()
            user["phase"] = "allocate"
            meta = json.loads(request(CUBE + "/sandboxes", method="POST", headers=token_headers, timeout=120,
                                      data={"templateID": TEMPLATE, "timeout": 900, "metadata": {TAG: run_id}}))
            identifier = meta["sandboxID"]
            if not re.fullmatch(r"[A-Za-z0-9_-]+", identifier):
                raise ValueError("unexpected Cube sandbox ID")
            user["sandbox"] = identifier
            user["sandbox_api_sec"] = elapsed()
            user["base"] = f"http://49983-{identifier}.cube.app"
            user["phase"] = "wait_envd"
            until = time.monotonic() + 30
            while True:
                try:
                    request(user["base"] + "/health", timeout=3)
                    break
                except OSError:
                    if time.monotonic() >= until:
                        raise
                    time.sleep(.25)
            user["provisioned_sec"] = elapsed()
            user["phase"] = "upload"
            for filename, content in user.pop("files").items():
                upload(user["base"], filename, content)
            user["ready_sec"] = elapsed()
        except Exception as error:
            user["failure"] = describe(error)

    def wait_for_result(user, route, auth, response, deadline):
        cursor = None
        while time.monotonic() < deadline:
            headers = auth if cursor is None else {**auth, "Last-Event-ID": cursor}
            event = None
            try:
                with connect(route + "/events", headers=headers, timeout=15) as stream:
                    user["sse_ok"] = True
                    while time.monotonic() < deadline and (line := stream.readline()):
                        if line.startswith(b"event: "):
                            event = line[7:].strip()
                        elif line.startswith(b"id: "):
                            cursor = line[4:].strip().decode("ascii")
                            user["sse_events"] = user.get("sse_events", 0) + 1
                        elif line.startswith(b"data: ") and event == b"result":
                            return json.loads(line[6:])
            except OSError:
                pass
            response = json.loads(request(route, headers=auth))
            if response["status"] in {"done", "failed", "cancelled"}:
                break
            time.sleep(.1)
        return response

    def invoke(user, barrier):
        try:
            auth = {"Authorization": "Bearer " + user["key"]}
            barrier.wait(15)
            user["phase"] = "submit"
            user["sent_sec"] = elapsed()
            response = json.loads(request(origin + "/v1/runs", method="POST", headers=auth,
                                          data={"workspace": "reconciliation", "session": "monthly", "key": run_id,
                                                "prompt": PROMPT}, timeout=45))
            user["ack_sec"] = elapsed()
            user["run_id"] = response["id"]
            route = origin + "/v1/runs/" + user["run_id"]
            response = wait_for_result(user, route, auth, response, time.monotonic() + 240)
            user["done_sec"] = elapsed()
            user["terminal"] = response["status"]
            user["attempt"] = response["attempt"]
            if user["terminal"] != "done":
                user["failure"] = redact(response.get("error") or "Run did not finish")
                return
            user["phase"] = "validate_artifacts"
            for filename in ("reconciliation.json", "exceptions.csv"):
                url = user["base"] + "/files?" + urllib.parse.urlencode({"path": f"/tmp/{filename}"})
                data = request(url, headers=ENVD_HEADERS, timeout=20)
                if filename.endswith(".json"):
                    actual = json.loads(data)
                    user["summary_ok"] = actual == user["expected"] and all(type(value) is int for value in actual.values())
                else:
                    reader = csv.DictReader(io.StringIO(data.decode("utf-8-sig")))
                    rows = list(reader)
                    actual = {row["order_id"]: (row["reason"], int(row["order_cents"]), int(row["payment_cents"])) for row in rows}
                    user["csv_ok"] = (reader.fieldnames == ["order_id", "reason", "order_cents", "payment_cents"]
                                      and len(rows) == len(actual) and actual == user["exceptions"])
                user["output_bytes"] = user.get("output_bytes", 0) + len(data)
        except Exception as error:
            user["failure"] = describe(error)
        finally:
            user["verified_sec"] = elapsed()
            print(f"  #{user['index']:03d} {user.get('terminal', 'incomplete')} "
                  f"JSON={user.get('summary_ok', False)} CSV={user.get('csv_ok', False)}"
                  f" {user.get('failure', '')}", flush=True)

    def durable_evidence():
        by_id = {user["run_id"]: user for user in users if user.get("run_id")}
        all_nonces = [user["nonce"] for user in users]
        result = sql(args.pg_container, f"""SELECT json_build_object('id', run.id, 'status', run.status, 'attempt', run.attempt,
            'events', coalesce(json_agg(event.event::json ORDER BY event.seq) FILTER (WHERE event.seq IS NOT NULL), '[]'::json))
            FROM {schema}.dsh_durable_runs run LEFT JOIN {schema}.dsh_durable_events event
            ON event.session = 'durable-' || run.id::text || '-' || run.attempt::text GROUP BY run.id;""")
        for line in result.splitlines():
            record = json.loads(line)
            if user := by_id.get(record["id"]):
                own, events = user["nonce"], record["events"]
                turn = next((event["time"] for event in events if event["type"] == "turn/start"), None)
                user["turn_started_at_ms"] = turn
                assistants = [event for event in events if event["type"] == "assistant/message"]
                counted = [read_usage(event) for event in assistants]
                tool_failures = [event["data"] for event in events if event["type"] == "tool/result"
                                 and event["data"].get("message", {}).get("isError")]
                error_codes = [item.get("error", {}).get("code", "NO_ERROR_CODE") for item in tool_failures]
                error_codes = [code if isinstance(code, str) and re.fullmatch(r"[A-Z0-9_]{1,80}", code) else "NONSTANDARD_CODE" for code in error_codes]
                user.update(durable_status=record["status"], durable_events=len(events),
                            durable_completed=any(event["type"] == "turn/end" and event["data"]["reason"]["kind"] == "completed" for event in events),
                            tool_calls=sum(event["type"] == "tool/call" for event in events),
                            tool_errors=len(tool_failures), tool_error_codes=error_codes[:5],
                            steps_with_usage=sum(value > 0 for value in counted), tokens=sum(counted),
                            foreign_nonce=any(nonce != own and nonce in line for nonce in all_nonces))
        timing_exists = sql(args.pg_container, f"SELECT to_regclass('{schema}.dsh_bench_timing') IS NOT NULL;") == "t"
        if timing_exists:
            result = sql(args.pg_container, f"""SELECT json_build_object('id', id, 'dispatch_ms',
              1000*extract(epoch from (claimed_at-submitted_at)), 'claimed_at_ms', 1000*extract(epoch from claimed_at),
              'execute_ms', 1000*extract(epoch from (settled_at-claimed_at)))
              FROM {schema}.dsh_bench_timing;""")
            for line in result.splitlines():
                record = json.loads(line)
                if user := by_id.get(record.pop("id")):
                    user.update(record)
                    if user.get("turn_started_at_ms") is not None and record.get("claimed_at_ms") is not None:
                        user["claim_to_turn_ms"] = user["turn_started_at_ms"] - record["claimed_at_ms"]
        for user in users:
            user["ok"] = bool(user.get("terminal") == "done" and user.get("summary_ok") and user.get("csv_ok")
                              and user.get("durable_status") == "done" and user.get("durable_completed")
                              and user.get("tool_calls", 0) > 0 and user.get("tokens", 0) > 0 and not user.get("foreign_nonce", True))
            if not user["ok"] and not user.get("failure"):
                user["failure"] = "artifact, isolation, or durable evidence check failed"

    def list_owned():
        values = json.loads(request(CUBE + "/sandboxes", headers=token_headers, timeout=12))
        return [row["sandboxID"] for row in values if (row.get("metadata") or {}).get(TAG) == run_id]

    def delete(user):
        identifier = user.get("sandbox")
        if identifier is None:
            return
        url = CUBE + "/sandboxes/" + identifier
        try:
            try:
                request(url, method="DELETE", headers=token_headers, timeout=25)
            except urllib.error.HTTPError as error:
                if error.code != 404:
                    raise
            until = time.monotonic() + 20
            while time.monotonic() < until:
                try:
                    request(url, headers=token_headers, timeout=5)
                except urllib.error.HTTPError as error:
                    if error.code == 404:
                        user["deleted"] = True
                        return
                    raise
                time.sleep(.25)
            user["cleanup_error"] = "sandbox still listed after DELETE"
        except Exception as error:
            user["cleanup_error"] = describe(error)

    with tempfile.TemporaryDirectory(prefix="dsh-durable-bench-") as directory:
        temp = pathlib.Path(directory)
        sandbox_file = temp / "sandboxes.json"
        sandbox_file.write_text("{}\n")
        try:
            sql(args.pg_container, f"CREATE SCHEMA {schema};")
            schema_created = True
            pid = int(subprocess.check_output(["docker", "inspect", "-f", "{{.State.Pid}}", args.pg_container], text=True))
            pg_group = cgroup(pid)
            if pg_group is None or not (pg_group / "memory.current").is_file():
                raise RuntimeError("isolated PostgreSQL container's cgroup is unavailable")
            origin = f"http://127.0.0.1:{start_role('api', sandbox_file, temp)}"
            start_role("worker", sandbox_file, temp)
            monitor = threading.Thread(target=collect, args=(children, pg_group, users, samples, stop, start), daemon=True)
            mark("baseline")
            monitor.start()
            time.sleep(3)
            mark("provisioning")
            prep_barrier = threading.Barrier(len(users))
            parallel(lambda user: prepare(user, prep_barrier), users)
            ready = [user for user in users if "ready_sec" in user]
            updated = temp / "sandboxes.tmp"
            updated.write_text(json.dumps({user["owner"]: user["sandbox"] for user in ready}) + "\n")
            updated.replace(sandbox_file)
            mark("ready")
            print(f"prepared {len(ready)}/{len(users)}", flush=True)
            mark("run")
            if ready:
                submit_barrier = threading.Barrier(len(ready))
                parallel(lambda user: invoke(user, submit_barrier), ready)
            mark("verified")
            durable_evidence()
            pg_backends = int(sql(args.pg_container, "SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid <> pg_backend_pid();"))
            time.sleep(3)
        except (Exception, KeyboardInterrupt) as error:
            failure = describe(error)
        finally:
            mark("cleanup")
            for child in children.values():
                if child.poll() is None:
                    child.terminate()
            for child in children.values():
                try:
                    child.wait(timeout=12)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            try:
                traces(temp / "worker.log")
            except (OSError, ValueError) as error:
                failure = failure or describe(error)
            parallel(delete, users)
            try:
                remaining = list_owned()
                for _ in range(2):
                    parallel(delete, [dict(sandbox=value) for value in remaining])
                    time.sleep(.6)
                    remaining = list_owned()
                for user in users:
                    if user.get("sandbox") and user["sandbox"] not in remaining:
                        user["cleanup_confirmed_absent"] = True
            except Exception as error:
                failure = failure or describe(error)
            if schema_created:
                try:
                    sql(args.pg_container, f"DROP SCHEMA {schema} CASCADE;")
                except Exception as error:
                    failure = failure or describe(error)
            stop.set()
            if monitor:
                monitor.join(timeout=3)
            mark("end")
            skip = {"key", "sandbox", "base", "owner", "files", "exceptions", "nonce", "expected", "run_id"}
            summary = summarize(users, phases, samples)
            report = dict(run=run_id, seed=args.seed, implementation="dsh-durable", model=MODEL, template=TEMPLATE,
                          order_rows_per_user=ORDERS, corpus_users=args.users, worker_processes=1, worker_slots=slots, host_cpus=os.cpu_count(),
                          phases=phases, samples=samples, pg_backends_after_work=pg_backends,
                          cleanup_remaining=None if remaining is None else len(remaining), error=failure,
                          summary=summary, users=[{key: value for key, value in user.items() if key not in skip} for user in users])
            if failure or summary["successes"] != len(users):
                report["diagnostics"] = {role: diagnostic_tail(temp / f"{role}.log") for role in children}
            args.out.write_text(json.dumps(report, ensure_ascii=False) + "\n")
            print(json.dumps(dict(summary=summary, error=failure, cleanup_remaining=report["cleanup_remaining"])), flush=True)
            report_ok = not failure and remaining == [] and summary["successes"] == len(users)
    return 0 if report_ok else 1


def terminate(_signal, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    raise SystemExit(main())
