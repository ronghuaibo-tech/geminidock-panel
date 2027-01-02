"""Offline smoke test. Pass a trusted GeminiDock core directory, not a real task."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch


class CoreWait(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        env = patch.dict(os.environ, {"GEMINI_APP_RUN_STATE_DIR": str(self.root / 'state')}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.cli = runpy.run_path(str(CORE / 'gemini-app-run'))['cmd_run'].__globals__
        self.mcp = runpy.run_path(str(CORE / 'mcp_server.py'))['handle_request'].__globals__
        self.clock = time.time()
        self.started = None
        self.busy = 0
        self.stop = Mock(return_value=True)
        self.cli.update(
            time=Mock(time=lambda: self.clock, monotonic=lambda: self.clock, sleep=self.advance),
            signal=Mock(), subprocess=Mock(spec=[]),
            fair_lock=lambda *a, **kw: contextlib.nullcontext(True),
            run_helper_json=self.helper, get_gemini_app_pids=lambda: [1],
            maybe_auto_restart_gemini_app_locked=lambda *a, **kw: (False, {}),
            check_conv_health_locked=lambda *a: (True, 0, '', {}),
            try_dismiss_backup_prompt_nonblocking=lambda: (False, {}),
            try_check_conv_status_nonblocking=self.observe, should_attempt_auto_restart=lambda: False,
            stop_active_conversation=self.stop, release_pool_lease=Mock(),
        )

    def helper(self, args, **kwargs):
        if args[0] == 'resolve-mount':
            return 0, dict(ok=True, folder_mode='exact', mount_dir=str(self.root))
        self.assertIn(args[0], ('dispatch', 'continue-conv'))
        if self.busy:
            self.busy -= 1
            return 13, dict(ok=False, pool_all_busy=True)
        self.started = self.clock
        return 0, dict(ok=True, continued=True, conv_id='local-test')

    def observe(self, *args, **kwargs):
        elapsed = self.clock - self.started
        # Both prolonged human confirmation and a temporarily hidden sidebar
        # must survive without implying approval, cancellation or a lost task.
        if elapsed <= 480:
            return True, dict(conv_found=True, needs_attention=True)
        if elapsed <= 1320:
            return True, dict(conv_found=False, gemini_running=True)
        return True, dict(conv_found=True, in_progress=True)

    def advance(self, seconds):
        self.clock += seconds
        if self.started is None:
            return
        elapsed = self.clock - self.started
        if elapsed >= 3600:
            task = next((self.root / '.gemini-task').iterdir())
            (task / 'result.md').write_text('PASS\nDONE\n')
        self.assertLess(elapsed, 3700, 'task did not finish after DONE')

    def request(self, name, **options):
        args = {'dir': str(self.root), **options}
        if name == 'followup':
            args.update(conv_id='local-test', text='review')
        else:
            args.update(brief_text='execute')
        return self.mcp['handle_request'](dict(id=1, method='tools/call', params=dict(name=name, arguments=args)))

    def run_task(self, name, **options):
        # Exercise MCP argument handling, CLI parsing and the actual cmd_run loop.
        # Only the child process boundary, OS/UI operations and clock are fakes.
        def launch(argv, **kw):
            args = self.cli['build_parser']().parse_args(argv[1:])
            with contextlib.redirect_stdout(kw['stdout']), contextlib.redirect_stderr(kw['stderr']):
                code = self.cli['cmd_run'](args)
            return Mock(pid=os.getpid(), poll=lambda: code)

        self.mcp['subprocess'] = Mock(DEVNULL=-3, Popen=launch)
        result = self.request(name, **options)['result']
        state = self.mcp['_find_task_by_pid'](os.getpid())
        json.dumps(state, allow_nan=False)
        return result, state

    def assert_unlimited(self, name, **options):
        result, state = self.run_task(name, **options)
        self.assertFalse(result.get('isError'), result)
        self.assertEqual(json.loads(result['content'][0]['text'])['status'], 'done')
        self.assertEqual(state['status'], 'done')
        self.assertEqual(state['timeout_min'], 0)
        self.assertIsNone(state['deadline_ts'])
        self.assertGreaterEqual(state['elapsed_sec'], 3600)
        self.assertEqual(state['extended'], 0)
        self.stop.assert_not_called()

    def test_default_dispatch(self):
        self.assert_unlimited('dispatch')

    def test_default_followup(self):
        self.assert_unlimited('followup')

    def test_queue_can_outlast_old_dispatch_budget(self):
        self.busy = 12
        self.assert_unlimited('dispatch', timeout_min=0, timeout=15)

    def test_registration_not_a_timer(self):
        for name in ('dispatch', 'followup'):
            process = Mock(pid=123, poll=lambda: None)
            launch = Mock(return_value=process)
            def registered(pid, brief):
                self.assertEqual(pid, 123)
                return {'task_id': '20270101-120000', 'status': 'queued'}
            self.mcp.update(subprocess=Mock(DEVNULL=-3, Popen=launch), threading=Mock(),
                            time=Mock(time=lambda: self.clock, monotonic=lambda: self.clock, sleep=self.advance),
                            _registered_task=registered)
            start = self.clock
            payload = json.loads(self.request(name, timeout=3, timeout_min=15, wait_seconds=145)['result']['content'][0]['text'])
            self.assertEqual(payload['status'], 'running')
            self.assertEqual(payload['task_id'], '20270101-120000')
            self.assertEqual(self.clock, start)
            argv = launch.call_args.args[0]
            self.assertEqual(float(argv[argv.index('--timeout') + 1]), 0)
            process.kill.assert_not_called()
            process.terminate.assert_not_called()

    def test_legacy_limits_and_env_overrides_cannot_shorten_wait(self):
        os.environ.update(GEMINI_APP_MAX_POOL_BUSY_RETRIES='1', GEMINI_APP_RUN_DISPATCH_TIMEOUT_SEC='1')
        self.busy = 12
        self.assert_unlimited('dispatch', timeout_min=0.5, wait_seconds=1, background=False)

    def test_idle_sidebar_never_causes_reprompt_or_early_failure(self):
        self.cli.update(try_check_conv_status_nonblocking=lambda *a, **kw: (True, dict(conv_found=True, in_progress=False)),
                        continue_conv_locked=Mock(side_effect=AssertionError('must not send a prompt just because the UI is idle')))
        self.assert_unlimited('dispatch')

    def test_alias_paths_recover_task_id_and_reject_pid_reuse(self):
        state = self.mcp['STATE_DIR']
        (state / 'tasks').mkdir(parents=True)
        alias = self.root / 'tmp-alias'
        alias.symlink_to(state, target_is_directory=True)
        path = alias / 'new.md'
        path.write_text('test')
        for tid, brief in [('20270101-120000',path.resolve()),('20270101-120001',state / 'old.md')]:
            (state / 'tasks' / (tid + '-777.json')).write_text(json.dumps(dict(pid=777,task_id=tid,brief_src=str(brief),status='running')))
        find = self.mcp['_registered_task']
        self.assertEqual(find(777, path)['task_id'], '20270101-120000')
        self.assertEqual(find(777, alias / 'other.md'), {})
        proc = Mock(pid=777, wait=lambda:1)
        self.mcp['_reap_detached_proc'](proc, state/'ignored.log', path)
        self.assertEqual(find(777,path)['status'],'exited')
        self.assertEqual(find(777,state/'old.md')['status'],'running')

    def test_summary_is_bounded_and_full_is_explicit(self):
        result, state = self.run_task('dispatch')
        receipt = json.loads(result['content'][0]['text'])
        self.assertEqual(receipt['summary'], 'PASS')
        self.assertTrue(receipt['done_marker'])
        self.assertEqual(receipt['result_path'], state['result_path'])
        self.assertNotIn('result', receipt)
        report = Path(state['result_path'])
        report.write_text('状态: partial\n---\n' + 'private-evidence' * 20000 + '\nDONE\n')
        def status(**options):
            res = self.request('status', task_id=state['task_id'], **options)
            return json.loads(res['result']['content'][0]['text'])
        brief = status()
        self.assertEqual(brief['summary'], '状态: partial')
        self.assertNotIn('private-evidence', str(brief))
        self.assertEqual(status(result_mode='full')['result'], report.read_text())
        report.write_text('甲' * 10000)
        self.assertEqual(len(status()['summary']), 600)
        self.assertFalse(status()['done_marker'])
        report.unlink()
        report.symlink_to(state['brief_copy'])
        self.assertFalse(status()['evidence_available'])

    def test_independent_review_uses_exact_fresh_slot(self):
        calls = []
        def helper(args, **kw):
            calls.append(args)
            if args[0] == 'prepare-pool-slot':
                return 0, dict(ok=True, conv_id='brand-new', mount_dir=str(self.root), slot_idle_ready=True)
            return self.helper(args, **kw)
        self.cli['run_helper_json'] = helper
        result, state = self.run_task('dispatch', independent_review=True)
        self.assertTrue(json.loads(result['content'][0]['text'])['independent_review'])
        self.assertEqual([c[0] for c in calls[:3]], ['resolve-mount', 'prepare-pool-slot', 'continue-conv'])
        self.assertEqual(calls[2][calls[2].index('--conv-id') + 1], 'brand-new')
        self.assertEqual(state['conv_id'], 'brand-new')
        self.assertNotIn('dispatch', [c[0] for c in calls])

    def test_no_fallback_to_existing_conversation(self):
        def helper(args, **kw):
            if args[0] == 'resolve-mount':
                return self.helper(args, **kw)
            self.assertEqual(args[0], 'prepare-pool-slot')
            return 13, dict(ok=False)
        self.cli['run_helper_json'] = helper
        result, state = self.run_task('dispatch', independent_review=True)
        self.assertTrue(result['isError'])
        self.assertEqual(state['status'], 'failed')
        self.assertIsNone(self.started)

    def test_invalid_contracts_do_not_launch(self):
        self.mcp['subprocess'] = Mock(spec=[])
        for kind, options in [('followup', {'independent_review': True}), ('dispatch', {'result_mode': 'other'}),
                              ('dispatch', {'independent_review': 'true'}), ('dispatch', {'independent_review': True, 'conv_id': 'old'})]:
            self.assertEqual(self.request(kind, **options)['error']['code'], -32602)
        self.assertRaises(ValueError, self.mcp['_run_dispatch'], str(self.root), 'a'*1201)
        for tool in self.mcp['TOOLS']:
            self.assertEqual(tool['inputSchema']['properties']['result_mode']['default'], 'summary')

    def test_state_files_are_private(self):
        self.addCleanup(os.umask, os.umask(0o022))
        state = self.root / 'state'
        self.cli['cmd_status'] = lambda args: self.cli['ensure_state_dirs']() or 0
        with patch.object(sys, 'argv', ['gemini-app-run', 'status']):
            self.cli['main']()
        self.assertEqual(state.stat().st_mode & 0o777, 0o700)
        os.umask(0o022)
        with patch.object(sys, 'stdin', io.StringIO('')):
            self.mcp['main']()
        note = state / 'note'
        note.write_text('x')
        self.assertEqual(note.stat().st_mode & 0o777, 0o600)

    def test_defaults_and_validation(self):
        self.assertEqual(self.cli['build_parser']().parse_args([]).timeout, 0)
        for tool in self.mcp['TOOLS']:
            if tool['name'] in ('dispatch', 'followup'):
                self.assertTrue({'timeout','timeout_min','wait_seconds','background'}.isdisjoint(tool['inputSchema']['properties']))


if __name__ == '__main__':
    CORE = Path(sys.argv.pop(1)).resolve(strict=True)
    unittest.main(verbosity=2)
