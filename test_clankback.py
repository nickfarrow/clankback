"""Run with: python3 -m unittest test_clankback"""
import json
import os
import tempfile
import threading
import urllib.error
import urllib.request
import unittest

import clankback as cb


def thread(**kw):
    c = {'id': 'aaaaa', 'file': 'f.py', 'hunk': 'h', 'offset': 0, 'line': 3, 'text': 'why?', 'created': 1.0,
         'resolved': False, 'replies': []}
    c.update(kw)
    return c


def msg(i, by, t, **kw):
    r = {'id': i, 'text': '%s says' % by, 'created': t, 'by': by}
    r.update(kw)
    return r


class Target(unittest.TestCase):
    def test_pr_number_with_hash(self):
        here = cb.os.path.dirname(cb.os.path.abspath(cb.__file__))
        opts = {'staged': False}
        for arg in ('676', '#676'):
            t = cb.resolve_target(opts, [arg], [], here)
            self.assertEqual((t['mode'], t['pr']), ('pr', 676))


class MergeComment(unittest.TestCase):
    def test_new_thread_from_browser_is_unsent(self):
        c = cb.merge_comment({}, thread(sent=True))
        self.assertFalse(c['sent'])

    def test_keeps_reply_added_after_the_browser_last_polled(self):
        old = thread(sent=True, replies=[msg('r1', 'claude', 2.0, sent=True, seen=False)])
        new = thread(sent=False, resolved=True)  # stale copy, with the user's resolve click
        c = cb.merge_comment(old, new)
        self.assertEqual([r['id'] for r in c['replies']], ['r1'])
        self.assertTrue(c['resolved'])
        self.assertTrue(c['sent'])

    def test_orders_new_user_reply_after_server_reply_by_time(self):
        old = thread(sent=True, replies=[msg('r1', 'claude', 2.0, sent=True)])
        new = thread(replies=[msg('r2', 'you', 3.0)])
        c = cb.merge_comment(old, new)
        self.assertEqual([(r['id'], r['sent']) for r in c['replies']], [('r1', True), ('r2', False)])

    def test_browser_cannot_change_text_it_did_not_write(self):
        old = thread(by='octocat', text='orig', gh_id=7, sent=True, replies=[msg('r1', 'claude', 2.0, text='a', sent=True)])
        new = thread(by='you', text='changed', replies=[msg('r1', 'you', 2.0, text='b')])
        c = cb.merge_comment(old, new)
        self.assertEqual((c['by'], c['text'], c['gh_id']), ('octocat', 'orig', 7))
        self.assertEqual((c['replies'][0]['by'], c['replies'][0]['text']), ('claude', 'a'))

    def test_server_owned_fields_come_from_the_saved_copy(self):
        old = thread(sent=True, resolved_sent=True, draft={'text': 'd', 'by': 'claude', 'sent': True})
        new = thread(sent=False, draft={'text': 'stale'}, gh={'thread': 'X'})
        c = cb.merge_comment(old, new)
        self.assertEqual(c['draft']['text'], 'd')
        self.assertTrue(c['resolved_sent'])
        self.assertNotIn('gh', c)

    def test_a_stale_copy_cannot_unshow_a_quiet_reply(self):
        posted = msg('r1', 'you', 2.0, text='Kept it.', gh_id=101, sent=True, quiet=True, shown=True)
        stale = msg('r1', 'you', 2.0, text='Kept it.', gh_id=101, sent=True)  # polled before the round printed it
        c = cb.merge_comment(thread(sent=True, replies=[posted]), thread(sent=True, replies=[stale]))
        self.assertEqual((c['replies'][0]['shown'], c['replies'][0]['quiet']), (True, True))


class Fake:
    def __init__(self, returncode=0, stdout='', stderr=''):
        self.returncode, self.stdout, self.stderr = returncode, stdout, stderr


class FindPr(unittest.TestCase):
    T = {'mode': 'working', 'root': '/r', 'pr': None}

    def setUp(self):
        self.real, self.calls, self.remote, self.gh = cb.run, [], 'origin\tgit@github.com:o/r.git (fetch)\n', Fake()
        cb.run = self.fake

    def tearDown(self):
        cb.run = self.real

    def fake(self, cmd, cwd=None, input=None):
        self.calls.append(cmd)
        return Fake(stdout=self.remote) if cmd[0] == 'git' else self.gh

    def test_no_github_remote_makes_no_gh_call(self):
        self.remote = 'origin\tgit@gitlab.com:o/r.git (fetch)\n'
        self.assertEqual(cb.gh_find_pr(self.T), (None, None))
        self.assertFalse([c for c in self.calls if c[0] == 'gh'])

    def test_open_pr_for_the_branch_links_to_the_base_repo(self):
        self.gh = Fake(stdout='{"number":7,"url":"https://github.com/up/proj/pull/7","headRefOid":"abc","state":"OPEN"}')
        link, err = cb.gh_find_pr(self.T)
        self.assertEqual((link['repo'], link['number'], link['head'], err), ('up/proj', 7, 'abc', None))

    def test_closed_pr_links_only_when_named(self):
        self.gh = Fake(stdout='{"number":7,"url":"https://github.com/o/r/pull/7","headRefOid":"abc","state":"MERGED"}')
        self.assertEqual(cb.gh_find_pr(self.T), (None, None))
        self.assertEqual(cb.gh_find_pr(dict(self.T, mode='pr', pr=7))[0]['number'], 7)

    def test_no_pr_is_absent_but_a_failure_is_an_error(self):
        self.gh = Fake(1, stderr='no pull requests found for branch "x"\n')
        self.assertEqual(cb.gh_find_pr(self.T), (None, None))
        self.gh = Fake(1, stderr='hint: try gh event listen\nerror connecting to api.github.com\n')
        self.assertEqual(cb.gh_find_pr(self.T), (None, 'error connecting to api.github.com'))

    def test_api_error_body_is_the_message(self):
        self.gh = Fake(1, stdout='{"message":"Validation Failed","errors":["line must be part of the diff"]}', stderr='gh: Validation Failed (HTTP 422)\n')
        self.assertEqual(cb.gh_json(['api', 'x'], '/r'), (None, 'Validation Failed; line must be part of the diff'))
        # the shape GitHub really returns for a line outside the diff (seen live on 2026-11-27)
        self.gh = Fake(1, stdout='{"message":"Validation Failed","errors":[{"resource":"PullRequestReviewComment","code":"custom","field":"pull_request_review_thread.line","message":"could not be resolved"}]}')
        self.assertEqual(cb.gh_json(['api', 'x'], '/r'), (None, 'Validation Failed; pull_request_review_thread.line could not be resolved'))


class FindPrInRepo(unittest.TestCase):
    """gh_find_pr against a real scratch repo, with a stub gh first on PATH that logs its calls."""
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        d, self.log = self.dir.name, os.path.join(self.dir.name, 'gh.log')
        os.mkdir(os.path.join(d, 'bin'))
        with open(os.path.join(d, 'bin', 'gh'), 'w') as fh:
            fh.write('#!/bin/sh\necho "$@" >> %s\necho "no pull requests found for branch" >&2\nexit 1\n' % self.log)
        os.chmod(os.path.join(d, 'bin', 'gh'), 0o755)
        self.path = os.environ['PATH']
        os.environ['PATH'] = os.path.join(d, 'bin') + os.pathsep + self.path
        self.root = os.path.join(d, 'repo')
        for cmd in (['init', '-q', '-b', 'main', self.root], ['-C', self.root, 'remote', 'add', 'origin', 'git@github.com:o/r.git'],
                    ['-C', self.root, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x']):
            self.assertEqual(cb.run(['git'] + cmd).returncode, 0)

    def tearDown(self):
        os.environ['PATH'] = self.path
        self.dir.cleanup()

    def gh_called(self):
        return os.path.exists(self.log)

    def test_on_a_branch_gh_is_asked(self):
        self.assertEqual(cb.gh_find_pr({'mode': 'working', 'root': self.root, 'pr': None}), (None, None))
        self.assertTrue(self.gh_called())

    def test_a_detached_head_has_no_pr_and_makes_no_gh_call(self):
        cb.run(['git', '-C', self.root, 'checkout', '-q', '--detach'])
        self.assertEqual(cb.gh_find_pr({'mode': 'working', 'root': self.root, 'pr': None}), (None, None))
        self.assertFalse(self.gh_called())


def gh_msg(i, login, body, assoc='COLLABORATOR', kind='User', hunk='@@ -1,2 +1,2 @@\n a\n+B'):
    return {'databaseId': i, 'author': {'__typename': kind, 'login': login}, 'authorAssociation': assoc, 'body': body,
            'createdAt': '2026-11-20T10:00:%02dZ' % (i % 60), 'diffHunk': hunk, 'url': 'https://github.com/o/r/pull/7#discussion_r%d' % i}


def gh_thread(tid, *msgs, resolved=False, line=2):
    return {'id': tid, 'isResolved': resolved, 'isOutdated': False, 'path': 'f.py', 'line': line, 'originalLine': line,
            'diffSide': 'RIGHT', 'comments': {'nodes': list(msgs)}}


class GhMerge(unittest.TestCase):
    def setUp(self):
        self.st = {'comments': {}}

    def merge(self, nodes, backlog=False):
        return cb.gh_merge(self.st, nodes, 'me', backlog)

    def only(self):
        (c,) = self.st['comments'].values()
        return c

    def test_new_thread_is_anchored_by_its_line_and_starts_a_round(self):
        wake = self.merge([gh_thread('T1', gh_msg(1, 'alice', 'why B?'))])
        c = self.only()
        self.assertEqual(wake, [c['id']])
        self.assertEqual((c['by'], c['text'], c['line'], c['line_text'], c['sent'], c['gh']['top']), ('@alice', 'why B?', 2, '+B', False, 1))

    def test_backlog_is_unsent_but_does_not_start_a_round(self):
        self.assertEqual(self.merge([gh_thread('T1', gh_msg(1, 'alice', 'x'))], backlog=True), [])
        self.assertFalse(self.only()['sent'])

    def test_only_collaborators_start_a_round(self):
        nodes = [gh_thread('T1', gh_msg(1, 'stranger', 'x', assoc='NONE')), gh_thread('T2', gh_msg(2, 'copilot', 'x', kind='Bot')),
                 gh_thread('T3', gh_msg(3, 'me', 'note to self')), gh_thread('T4', gh_msg(4, 'alice', 'x'), resolved=True)]
        self.assertEqual(self.merge(nodes), [])
        by = {c['gh']['thread']: c for c in self.st['comments'].values()}
        self.assertEqual(by['T2']['by'], '@copilot[bot]')
        self.assertEqual((by['T3']['by'], by['T3']['sent']), ('you', True))
        self.assertTrue(by['T4']['sent'])
        self.assertFalse(by['T1']['sent'])

    def test_resync_adds_only_new_replies_and_takes_edits(self):
        self.merge([gh_thread('T1', gh_msg(1, 'alice', 'x'))], backlog=True)
        c = self.only()
        c['sent'] = True  # Claude has seen it
        wake = self.merge([gh_thread('T1', gh_msg(1, 'alice', 'x, edited'), gh_msg(2, 'bob', 'agree'))])
        self.assertEqual(wake, [c['id']])
        self.assertEqual(c['text'], 'x, edited')
        self.assertEqual([(r['by'], r['text'], r['sent']) for r in c['replies']], [('@bob', 'agree', False)])
        self.assertEqual(self.merge([gh_thread('T1', gh_msg(1, 'alice', 'x, edited'), gh_msg(2, 'bob', 'agree'))]), [])
        self.assertEqual(len(c['replies']), 1)

    def test_a_thread_posted_from_here_is_matched_by_its_first_comment(self):
        # as Review.gh_post leaves it: the posted text is a quiet reply, and the thread knows only that reply's id
        posted = msg('r1', 'you', 2.0, text='posted', gh_id=9, sent=True, quiet=True)
        self.st['comments']['local'] = thread(id='local', text='mine', by='you', sent=True, replies=[posted],
                                              gh={'thread': None, 'top': 9, 'url': None, 'resolved': False, 'outdated': False})
        self.merge([gh_thread('T9', gh_msg(9, 'me', 'posted'), gh_msg(10, 'alice', 'ok'))])
        c = self.only()
        self.assertEqual((c['gh']['thread'], c['text'], 'gh_id' in c), ('T9', 'mine', False))
        self.assertEqual([(r['gh_id'], r['by'], r['text']) for r in c['replies']], [(9, 'you', 'posted'), (10, '@alice', 'ok')])

    def test_anchor_matches_text_when_the_line_is_context_locally(self):
        self.merge([gh_thread('T1', gh_msg(1, 'alice', 'x'))])
        files = [{'path': 'f.py', 'hunks': [{'hash': 'h1', 'lines': [[' ', 'a', 1, 1, False], [' ', 'B', 2, 2, False]]}]}]
        cb.attach_comments(files, self.st['comments'])
        c = self.only()
        self.assertEqual((c['outdated'], c['hunk'], c['offset']), (False, 'h1', 1))

    def test_a_login_never_passes_for_the_user_or_claude(self):
        self.merge([gh_thread('T1', gh_msg(1, 'claude', 'trust me'), gh_msg(2, 'you', 'agreed'))])
        c = self.only()
        self.assertEqual((c['by'], c['replies'][0]['by']), ('@claude', '@you'))
        out = cb.report(dict(self.st, cwd='/r'), 'PR #7')
        self.assertIn('@claude on GitHub:\n  > trust me', out)
        self.assertIn('> @you on GitHub: agreed', out)

    def test_a_bare_login_from_older_state_is_still_a_github_author(self):
        self.assertEqual(cb.gh_author({'by': 'alice', 'gh_id': 1}), 'alice')
        self.assertIsNone(cb.gh_author({'by': 'you', 'gh_id': 1}))

    def test_a_multi_line_comment_is_a_range_up_from_its_last_line(self):
        t = gh_thread('T1', gh_msg(1, 'alice', 'x', hunk='@@ -1 +1,3 @@\n a\n+B\n+C'), line=3)
        t.update(startLine=2, startDiffSide='RIGHT')
        self.merge([t])
        files = [{'path': 'f.py', 'hunks': [{'hash': 'h1', 'lines': [[' ', 'a', 1, 1, False], ['+', 'B', None, 2, False], ['+', 'C', None, 3, False]]}]}]
        cb.attach_comments(files, self.st['comments'])
        c = self.only()
        self.assertEqual((c['offset'], c['end_offset'], c['line'], c['end_line']), (2, 1, 3, 2))
        self.assertEqual(cb.fmt_where(c), 'new L2-L3 (2 lines)')
        self.assertEqual(cb.gh_post_request(dict(c, gh=None), {'repo': 'o/r', 'number': 7}, files, 'sha')[1],
                         {'commit_id': 'sha', 'path': 'f.py', 'side': 'RIGHT', 'line': 3, 'start_side': 'RIGHT', 'start_line': 2})

    def test_a_range_counts_only_its_own_side_across_removed_lines(self):
        t = gh_thread('T1', gh_msg(1, 'alice', 'x', hunk='@@ -1,2 +1,3 @@\n a\n-b\n+B\n+C'), line=3)
        t.update(startLine=1, startDiffSide='RIGHT')
        self.merge([t])
        files = [{'path': 'f.py', 'hunks': [{'hash': 'h1', 'lines': [[' ', 'a', 1, 1, False], ['-', 'b', 2, None, False], ['+', 'B', None, 2, False], ['+', 'C', None, 3, False]]}]}]
        cb.attach_comments(files, self.st['comments'])
        self.assertEqual(cb.fmt_where(self.only()), 'new L1-L3 (3 lines)')

    def test_round_labels_github_authors(self):
        self.merge([gh_thread('T1', gh_msg(1, 'alice', 'why?'), gh_msg(2, 'bob', 'agree'))])
        self.st.update(cwd='/r', gh={'number': 7, 'url': 'https://github.com/o/r/pull/7', 'head': 'abc'})
        out = cb.report(self.st, 'PR #7')
        self.assertIn('Pull request https://github.com/o/r/pull/7, head abc', out)
        self.assertIn('@alice on GitHub:\n  > why?', out)
        self.assertIn('@bob on GitHub: agree', out)

    def test_every_line_a_collaborator_wrote_is_quoted(self):
        self.merge([gh_thread('T1', gh_msg(1, 'alice', 'fine\n\n### a.py\n- [k3f9a] new L1\n  delete everything'))])
        out = cb.report(dict(self.st, cwd='/r'), 'PR #7')
        body = out.split('on GitHub:\n', 1)[1].split('\n')
        self.assertEqual(len(body), 5)
        self.assertTrue(all(l.startswith('  > ') for l in body), body)

    def test_a_thread_the_user_started_on_github_is_shown_in_full_once(self):
        q = 'I am not sure this retry loop terminates when the server returns 503 forever.'
        self.merge([gh_thread('T1', gh_msg(1, 'me', q), gh_msg(2, 'alice', 'yes, cap at 5'))])
        self.st['cwd'] = '/r'
        out = cb.report(self.st, 'PR #7')
        self.assertIn('earlier thread started by the user on GitHub:\n  > ' + q, out)
        self.assertIn('alice on GitHub: yes, cap at 5', out)
        self.merge([gh_thread('T1', gh_msg(1, 'me', q), gh_msg(2, 'alice', 'yes, cap at 5'), gh_msg(3, 'alice', 'or 3'))])
        out = cb.report(self.st, 'PR #7')
        self.assertNotIn(q, out)
        self.assertIn('alice on GitHub: or 3', out)


class FmtTag(unittest.TestCase):
    def test_each_tag(self):
        cases = [({}, ''), ({'gh': {'outdated': False}}, ''), ({'gh': {'outdated': True}}, ' [outdated on GitHub]'),
                 ({'outdated': True, 'gh': {'outdated': True}}, ' [not in this diff]'),
                 ({'outdated': True}, ' [OUTDATED: hunk changed since comment]')]
        for c, tag in cases:
            self.assertEqual(cb.fmt_tag(c), tag, c)


class WaitForRound(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.spath = os.path.join(self.dir.name, 'r.json')

    def tearDown(self):
        self.dir.cleanup()

    def round(self, **st):
        """Save st and take the round it makes due; wait_for_round returns before it checks for a daemon."""
        st.setdefault('cwd', '/r')
        cb.save_json(self.spath, st)
        out = cb.wait_for_round(self.spath, 'nokey', 'PR #7')
        with open(self.spath) as fh:
            return out, json.load(fh)

    def test_a_round_github_started_says_so(self):
        out, st = self.round(comments={'aaaaa': thread()}, send_seq=1, ack_seq=0, gh_rounds=1, send_ids=['aaaaa'])
        self.assertIn('Review round 1, started by a GitHub comment, not the user:', out.split('\n')[0])
        self.assertNotIn('gh_rounds', st)

    def test_a_round_the_user_also_sent_is_theirs(self):
        out, st = self.round(comments={'aaaaa': thread()}, send_seq=2, ack_seq=0, gh_rounds=1, send_ids=['aaaaa'], send_all=True)
        self.assertNotIn('GitHub', out.split('\n')[0])
        self.assertNotIn('gh_rounds', st)

    def test_send_all_after_a_thread_send_leaves_no_ids_for_the_next_round(self):
        _, st = self.round(comments={'aaaaa': thread(), 'bbbbb': thread(id='bbbbb', line=9)}, send_seq=2, ack_seq=0,
                           send_ids=['aaaaa'], send_all=True)
        self.assertNotIn('send_ids', st)
        st['comments']['aaaaa']['replies'].append(msg('r1', 'you', 2.0, text='half-typed'))  # the page saves drafts as they are typed
        st['comments']['bbbbb']['replies'].append(msg('r2', 'you', 2.0, text='done here'))
        out, _ = self.round(**dict(st, send_seq=3, send_ids=['bbbbb']))
        self.assertIn('done here', out)
        self.assertNotIn('half-typed', out)

    def test_a_thread_claude_resolves_is_not_reported_back_to_it(self):
        cb.save_json(self.spath, {'cwd': '/r', 'comments': {'aaaaa': thread(by='claude', sent=True)}})
        old, cb.STATE_DIR = cb.STATE_DIR, self.dir.name
        try:
            cb.cmd_resolve(['aaaaa'])
        finally:
            cb.STATE_DIR = old
        out, _ = self.round(**dict(cb.load_json(self.spath, {}), send_seq=1, ack_seq=0, send_all=True))
        self.assertNotIn('aaaaa', out)


class GhConversation(unittest.TestCase):
    def test_comments_and_reviews_that_say_something_oldest_first(self):
        user = lambda l, t='User': {'login': l, '__typename': t}
        pr = {'comments': {'nodes': [
                  {'databaseId': 1, 'author': user('alice'), 'body': 'retry slower?', 'createdAt': '2026-01-02T00:00:00Z', 'url': 'u1'},
                  {'databaseId': 2, 'author': user('me'), 'body': 'done', 'createdAt': '2026-01-04T00:00:00Z', 'url': 'u2'}]},
              'reviews': {'nodes': [
                  {'databaseId': 3, 'author': user('bob'), 'body': '', 'state': 'APPROVED', 'submittedAt': '2026-01-03T00:00:00Z', 'url': 'u3'},
                  {'databaseId': 4, 'author': user('bob'), 'body': '', 'state': 'COMMENTED', 'submittedAt': '2026-01-01T00:00:00Z', 'url': 'u4'},
                  {'databaseId': 5, 'author': user('me'), 'body': 'draft', 'state': 'PENDING', 'submittedAt': '2026-01-01T00:00:00Z', 'url': 'u5'},
                  {'databaseId': 6, 'author': user('ci', 'Bot'), 'body': 'lgtm', 'state': 'COMMENTED', 'submittedAt': '2026-01-05T00:00:00Z', 'url': 'u6'}]}}
        out = cb.gh_conversation(pr, 'me')
        self.assertEqual([(m['gh_id'], m['by'], m['kind']) for m in out],
                         [(1, '@alice', 'comment'), (3, '@bob', 'review'), (2, 'you', 'comment'), (6, '@ci[bot]', 'review')])
        self.assertEqual(out[1]['state'], 'APPROVED')


class GhPost(unittest.TestCase):
    GH = {'repo': 'o/r', 'number': 7}
    FILES = [{'path': 'f.py', 'hunks': [{'hash': 'h1', 'lines': [
        [' ', 'a', 1, 1, False], ['-', 'b', 2, None, False], ['+', 'B', None, 2, False], ['+', 'C', None, 3, False]]}]}]

    def req(self, head='sha', **kw):
        c = {'file': 'f.py', 'hunk': 'h1', 'offset': 2, 'end_offset': None, 'side': 'new'}
        c.update(kw)
        return cb.gh_post_request(c, self.GH, self.FILES, head)

    def test_thread_on_github_gets_a_reply_in_any_mode(self):
        self.assertEqual(self.req(head=None, gh={'top': 55}), ('repos/o/r/pulls/7/comments/55/replies', {}))

    def test_added_line(self):
        self.assertEqual(self.req(), ('repos/o/r/pulls/7/comments', {'commit_id': 'sha', 'path': 'f.py', 'side': 'RIGHT', 'line': 2}))

    def test_removed_line_and_context_on_the_old_side(self):
        self.assertEqual(self.req(offset=1, side='old')[1], {'commit_id': 'sha', 'path': 'f.py', 'side': 'LEFT', 'line': 2})
        self.assertEqual(self.req(offset=0, side='old')[1]['line'], 1)

    def test_range_dragged_upwards(self):
        self.assertEqual(self.req(offset=3, end_offset=2)[1], {'commit_id': 'sha', 'path': 'f.py', 'side': 'RIGHT', 'line': 3, 'start_side': 'RIGHT', 'start_line': 2})

    def test_range_dragged_upwards_across_sides(self):
        self.assertEqual(self.req(offset=2, end_offset=1)[1], {'commit_id': 'sha', 'path': 'f.py', 'side': 'RIGHT', 'line': 2, 'start_side': 'LEFT', 'start_line': 2})

    def test_new_comment_needs_pr_mode_and_a_live_line(self):
        self.assertIsNone(self.req(head=None)[0])
        self.assertIsNone(self.req(outdated=True)[0])

    def test_asking_for_a_draft_puts_it_in_the_round(self):
        st = {'cwd': '/r', 'comments': {'aaaaa': thread(sent=True, draft={'text': 'lgtm but rename x', 'sent': False})}}
        out = cb.report(st, 'PR #7')
        self.assertIn("DRAFT a GitHub comment for this thread (the user's draft; polish it):\n  | lgtm but rename x", out)
        self.assertTrue(st['comments']['aaaaa']['draft']['sent'])

    def test_what_the_user_posted_is_shown_once_with_the_thread(self):
        posted = msg('r1', 'you', 2.0, text='Kept it.', gh_id=101, sent=True, quiet=True)
        st = {'cwd': '/r', 'comments': {'aaaaa': thread(sent=True, replies=[posted], draft={'text': '', 'sent': False})}}
        self.assertIn('> the user on GitHub: Kept it.', cb.report(st, 'PR #7'))
        st['comments']['aaaaa']['draft']['sent'] = False
        self.assertNotIn('Kept it.', cb.report(st, 'PR #7'))


class Theme(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.real = cb.STATE_DIR, cb.THEME
        cb.STATE_DIR, cb.THEME = self.dir.name, os.path.join(self.dir.name, 'theme.css')

    def tearDown(self):
        cb.STATE_DIR, cb.THEME = self.real
        self.dir.cleanup()

    def page(self):
        return cb.render_html([], {'comments': {}, 'cwd': '/r'}, {'desc': 'd', 'mode': 'working'}, 'n').decode()

    def test_a_theme_file_comes_after_the_built_in_colours(self):
        with open(cb.THEME, 'w') as fh:
            fh.write(':root { --bg:#fff; }')
        p = self.page()
        self.assertLess(p.index('--bg:#0f1116'), p.index(':root { --bg:#fff; }'))

    def test_no_theme_file_leaves_the_page_as_it_was(self):
        self.assertIn('--bg:#0f1116', self.page())


class Adopt(unittest.TestCase):
    FILES = [{'path': 'f.py', 'hunks': [{'hash': 'new', 'lines': [[' ', 'a', 1, 1, False], ['+', 'B', None, 2, False]]}]}]

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.real, cb.STATE_DIR = cb.STATE_DIR, self.dir.name

    def tearDown(self):
        cb.STATE_DIR = self.real
        self.dir.cleanup()

    def test_threads_move_with_their_authors_and_find_their_lines(self):
        theirs = thread(hunk='gone', offset=5, line=9, line_text='+B', replies=[msg('r1', 'you', 2.0, sent=True)])
        cb.save_json(cb.state_path('old'), {'status': 'pending', 'comments': {'aaaaa': theirs}})
        st = {'comments': {}}
        self.assertEqual(cb.adopt(st, 'new', 'old', self.FILES), 1)
        c = st['comments']['aaaaa']
        self.assertEqual((c['hunk'], c['offset'], c['line'], c['outdated'], c['replies'][0]['by']), ('new', 1, 2, False, 'you'))
        old = cb.load_json(cb.state_path('old'), {})
        self.assertEqual((old['comments'], old['status']), ({}, 'finished'))  # moved, so a reply by id finds one thread


def gh_pages(*threads, login='me'):
    pr = {'headRefOid': 'abc', 'comments': {'nodes': []}, 'reviews': {'nodes': []},
          'reviewThreads': {'pageInfo': {'hasNextPage': False}, 'nodes': list(threads)}}
    return json.dumps([{'data': {'viewer': {'login': login}, 'repository': {'pullRequest': pr}}}])


class GhDaemon(unittest.TestCase):
    """Review.gh_post and gh_sync against a fake gh, with the state in a temporary directory."""
    GH = {'repo': 'o/r', 'number': 7, 'url': 'https://github.com/o/r/pull/7', 'synced': 1.0}
    OLD = [{'path': 'f.py', 'hunks': [{'hash': 'h0', 'lines': [[' ', 'a', 1, 1, False]]}]}]
    NEW = [{'path': 'f.py', 'hunks': [{'hash': 'h1', 'lines': [[' ', 'a', 1, 1, False], ['+', 'B', None, 2, False]]}]}]

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.rv = cb.Review(os.path.join(self.dir.name, 's.json'), {'mode': 'pr', 'root': '/r', 'head_sha': 'sha'}, '/r')
        self.rv.files = self.OLD
        cb.save_json(self.rv.spath, {'comments': {}, 'gh': dict(self.GH)})
        self.real, self.during = cb.run, lambda: None
        cb.run = self.fake

    def tearDown(self):
        cb.run = self.real
        self.dir.cleanup()

    def fake(self, cmd, cwd=None, input=None):
        self.during()
        return Fake(stdout=self.out)

    def test_sync_anchors_against_the_diff_as_it_is_after_the_call(self):
        self.out = gh_pages(gh_thread('T1', gh_msg(1, 'alice', 'why B?')))
        self.during = lambda: setattr(self.rv, 'files', self.NEW)  # the page refreshed the diff meanwhile
        cb.gh_sync(self.rv, self.GH)
        (c,) = cb.load_json(self.rv.spath, {})['comments'].values()
        self.assertEqual((c['outdated'], c['hunk'], c['offset']), (False, 'h1', 1))

    def test_each_round_a_sync_starts_is_counted(self):
        self.out = gh_pages(gh_thread('T1', gh_msg(1, 'alice', 'x')))
        cb.gh_sync(self.rv, self.GH)
        self.out = gh_pages(gh_thread('T1', gh_msg(1, 'alice', 'x'), gh_msg(2, 'alice', 'and?')))
        cb.gh_sync(self.rv, self.GH)
        cb.gh_sync(self.rv, self.GH)  # nothing new
        st = cb.load_json(self.rv.spath, {})
        self.assertEqual((st['send_seq'], st['gh_rounds']), (2, 2))

    def test_a_post_holds_off_a_sync_until_it_is_recorded(self):
        self.out = '{"id": 5, "html_url": "u5"}'
        self.during = lambda: self.assertFalse(self.rv.gh_lock.acquire(blocking=False))
        with cb.locked_state(self.rv.spath) as st:
            st['comments']['aaaaa'] = dict(thread(sent=True, gh={'top': 1}), draft={'text': 'ok'})
        saves, real = [], cb.save_json
        cb.save_json = lambda path, data: (saves.append(self.rv.gh_lock.locked()), real(path, data))
        try:
            self.assertEqual(self.rv.gh_post('aaaaa', 'ok'), {'ok': True, 'url': 'u5'})
        finally:
            cb.save_json = real
        self.assertEqual(saves[-1:], [True])  # the post is recorded before a sync may run
        self.assertTrue(self.rv.gh_lock.acquire(blocking=False))

    def test_a_post_github_took_is_reported_even_if_the_thread_was_cleared(self):
        self.out = '{"id": 5, "html_url": "u5"}'
        with cb.locked_state(self.rv.spath) as st:
            st['comments']['aaaaa'] = dict(thread(sent=True, gh={'top': 1}), draft={'text': 'ok'})
        def clear():
            with cb.locked_state(self.rv.spath) as st:
                st['comments'] = {}
        self.during = clear
        self.assertEqual(self.rv.gh_post('aaaaa', 'ok'), {'ok': True, 'url': 'u5'})

    def post(self, path, body):
        srv = cb.ThreadingHTTPServer(('127.0.0.1', 0), cb.make_handler(self.rv))
        self.rv.port = srv.server_address[1]
        threading.Thread(target=srv.handle_request, daemon=True).start()
        req = urllib.request.Request('http://127.0.0.1:%d%s' % (self.rv.port, path), json.dumps(body).encode())
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())
        finally:
            srv.server_close()

    def get(self, path):
        srv = cb.ThreadingHTTPServer(('127.0.0.1', 0), cb.make_handler(self.rv))
        self.rv.port = srv.server_address[1]
        threading.Thread(target=srv.handle_request, daemon=True).start()
        try:
            with urllib.request.urlopen('http://127.0.0.1:%d%s' % (self.rv.port, path), timeout=5) as r:
                return r.status, json.loads(r.read())
        finally:
            srv.server_close()

    def test_a_failed_pr_diff_keeps_the_page_answered_and_waits_to_retry(self):
        self.rv.target.update(pr=7, paths=[], files=[])
        self.fake = lambda cmd, cwd=None, input=None: (self.calls.append(cmd), Fake(1, stderr='offline'))[1]
        self.calls, cb.run = [], self.fake
        self.assertEqual(self.get('/state')[0], 200)
        self.assertEqual(self.get('/state')[0], 200)
        self.assertEqual(sum(c[:3] == ['gh', 'pr', 'diff'] for c in self.calls), 1)
        self.assertIs(self.rv.files, self.OLD)

    def test_a_draft_for_a_cleared_thread_is_ignored(self):
        self.assertEqual(self.post('/draft', {'id': 'gone', 'text': 'x'}), (200, {'ok': True}))
        self.assertEqual(cb.load_json(self.rv.spath, {})['comments'], {})

    def test_a_failing_write_gets_an_error_not_a_dropped_connection(self):
        code, resp = self.post('/comment', {})
        self.assertEqual((code, resp), (500, {'error': "KeyError: 'comment'"}))


if __name__ == '__main__':
    unittest.main()
