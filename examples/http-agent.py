#!/usr/bin/env python3
"""Local HTTP/SSE example for AgentClient. Standard library only.
Run python3 examples/http-agent.py [port]. Text is echoed. Send "confirm"
to demonstrate a confirmation and a second POST on the same task.
This is a loopback demo without authentication or real tool execution.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sys
import threading
from urllib.parse import unquote
from uuid import uuid4

active = {}
lock = threading.Lock()


class Task:
    def __init__(self, request):
        self.ids = {k: request[k] for k in ('task_id', 'session_id', 'context_id') if k in request}
        self.confirm_id = str(uuid4()) if request['content'] == 'confirm' else None
        self.ready = threading.Event()
        self.decision = None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # Don't write task IDs or user content into logs.

    def reply(self, status, body=None):
        data = b'' if body is None else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def do_GET(self):
        if self.path != '/capabilities':
            return self.reply(404)
        self.reply(200, {'capabilities': [{'type': 'chat', 'name': 'http-demo'}]})

    def do_POST(self):
        parts = self.path.split('/')
        if len(parts) == 4 and parts[1] == 'tasks' and parts[3] == 'cancel':
            with lock:
                task = active.get(unquote(parts[2]))
                if task and not task.ready.is_set():
                    task.decision = 'cancel'
                    task.ready.set()
            return self.reply(204)
        if self.path != '/tasks':
            return self.reply(404)
        if self.headers.get_content_type() != 'application/json':
            return self.reply(415)
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 1024 * 1024:
                return self.reply(413)
            req = json.loads(self.rfile.read(length))
            if not isinstance(req, dict) or not isinstance(req.get('task_id'), str) or not req['task_id']:
                return self.reply(400)
        except ValueError:
            return self.reply(400)
        task_id = req['task_id']
        if req.get('type') == 'respond':
            answer = req.get('response')
            decision = answer.get('decision') if isinstance(answer, dict) else None
            if decision not in ('allow', 'deny', 'cancel'):
                return self.reply(400)
            with lock:
                task = active.get(task_id)
                valid = (task and task.confirm_id and task.confirm_id == req.get('confirm_id')
                         and task.ids.get('session_id') == req.get('session_id') and not task.ready.is_set())
                if valid:
                    task.decision = decision
                    task.ready.set()
            # Only acknowledge this POST. All later chunks belong on the first SSE stream.
            return self.reply(200 if valid else 409)
        if req.get('type') != 'chat' or not isinstance(req.get('content'), str):
            return self.reply(400)
        task = Task(req)
        with lock:
            duplicate = task_id in active
            if not duplicate:
                active[task_id] = task
        if duplicate:
            return self.reply(409)
        try:
            self.stream(task, req['content'])
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            with lock:
                active.pop(task_id, None)

    def stream(self, task, content):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()

        def emit(kind, text, **attrs):
            params = dict(task.ids, type=kind, content=[{'type': 'text', 'text': text}], **attrs)
            frame = {'jsonrpc': '2.0', 'method': 'stream.chunk', 'params': params}
            self.wfile.write(('data: ' + json.dumps(frame, ensure_ascii=False) + '\n\n').encode())
            self.wfile.flush()

        if task.confirm_id:
            emit('confirm_required', '是否显示示例值班安排？', confirm_id=task.confirm_id, done=False)
            task.ready.wait(60)
        else:
            emit('text', '收到：', done=False)
            task.ready.wait(0.35)
        with lock:
            task.ready.set()
            decision = task.decision
        if decision == 'cancel' or (task.confirm_id and decision is None):
            reason = 'task_cancelled' if decision == 'cancel' else 'interrupted'
            if task.confirm_id:
                emit('confirm_cancelled', '确认已失效', confirm_id=task.confirm_id, reason=reason, done=False)
            emit('text', '已取消' if decision == 'cancel' else '确认超时', done=True, reason=reason)
        elif task.confirm_id:
            emit('text', '示例排班：日班 A 组' if decision == 'allow' else '已拒绝', done=True)
        else:
            emit('text', content, done=True)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9001
    with ThreadingHTTPServer(('127.0.0.1', port), Handler) as server:
        print('http://127.0.0.1:%d' % server.server_port, flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
