#!/usr/bin/env python3
"""AgentClient stdio demo. Use python3 /absolute/path/to/stdio-agent.py.
Each task echoes the input, then demonstrates a confirmation. No commands run.
Keep stdout for JSONL frames only. Send diagnostic logs to stderr.
"""
import json
import sys
from uuid import uuid4


def emit(**fields):
    print(json.dumps(dict(jsonrpc='2.0', **fields), ensure_ascii=False), flush=True)


def chunk(ids, kind, text, **kwargs):
    emit(method='stream.chunk', params=dict(ids, type=kind, content=[{'type': 'text', 'text': text}], **kwargs))


def main():
    agent_id = 'stdio-example'
    ready = False
    waiting = {}
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if not isinstance(msg, dict) or msg.get('jsonrpc') != '2.0':
            continue
        method, p, rid = msg.get('method'), msg.get('params') or {}, msg.get('id')
        if not isinstance(p, dict):
            continue
        tid = p.get('task_id')
        if method == 'lifecycle.initialize':
            agent_id = (p.get('agentInfo') or {}).get('agent_id') or agent_id
            emit(id=rid, result={'protocolVersion': '1.0.0',
                                 'capabilities': {'chat': {}, 'streaming': {}, 'confirmations': {}},
                                 'serverInfo': {'name': 'stdio-agent-example', 'version': '1.0.0'}})
        elif method == 'lifecycle.initialized':
            ready = True
            emit(method='lifecycle.register', params={'agent_id': agent_id, 'capabilities': [
                {'type': 'chat', 'name': 'stdio-demo', 'description': '示例对话与确认'}]})
        elif not ready or not isinstance(tid, str) or not tid:
            if rid:
                emit(id=rid, error={'code': -32602, 'message': '请先初始化并提供任务 ID'})
        elif method == 'task.create':
            if tid in waiting or p.get('type') != 'chat' or not isinstance(p.get('content'), str):
                emit(id=rid, error={'code': -32602, 'message': '任务重复或格式无效'})
                continue
            ids = {k: p[k] for k in ('task_id', 'session_id', 'context_id') if k in p}
            cid = str(uuid4())
            waiting[tid] = (ids, cid)
            emit(id=rid, result={'task_id': tid, 'status': 'accepted'})
            chunk(ids, 'text', '收到：' + p['content'], done=False)
            chunk(ids, 'confirm_required', '是否显示示例值班安排？', confirm_id=cid, done=False)
        elif method == 'task.respond':
            ids, cid = waiting.get(tid, ({}, None))
            response = p.get('response')
            decision = response.get('decision') if isinstance(response, dict) else None
            if not cid or p.get('confirm_id') != cid or p.get('session_id') != ids.get('session_id'):
                emit(id=rid, error={'code': -32000, 'message': '确认已失效'})
                continue
            if decision not in ('allow', 'deny', 'cancel'):
                emit(id=rid, error={'code': -32602, 'message': '未知的确认选项'})
                continue
            del waiting[tid]
            emit(id=rid, result={'task_id': tid, 'status': 'accepted', 'confirm_id': cid, 'decision': decision})
            answer = {'allow': '示例排班：日班 A 组', 'deny': '已拒绝', 'cancel': '已取消'}
            chunk(ids, 'text', answer[decision], done=True)
        elif method == 'task.cancel':
            if tid in waiting:
                ids, cid = waiting.pop(tid)
                chunk(ids, 'confirm_cancelled', '确认已撤回', confirm_id=cid, reason='task_cancelled', done=False)
                chunk(ids, 'text', '已取消', done=True, reason='task_cancelled')
        elif rid:
            emit(id=rid, error={'code': -32601, 'message': '未知方法'})


if __name__ == '__main__':
    main()
