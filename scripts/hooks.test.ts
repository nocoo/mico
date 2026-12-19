import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const prePush = fileURLToPath(new URL('../.githooks/pre-push', import.meta.url))

test('pre-push builds the exact worktree without relinking shared dependencies', () => {
	const directory = mkdtempSync(join(tmpdir(), 'mico-hook-test-'))
	const repo = join(directory, 'repo')
	const bin = join(directory, 'bin')
	const log = join(directory, 'commands.log')
	const env = { ...process.env }
	for (const key of Object.keys(env)) {
		if (key.startsWith('GIT_')) delete env[key]
	}
	env.GIT_CONFIG_GLOBAL = '/dev/null'
	env.GIT_CONFIG_NOSYSTEM = '1'
	env.PATH = `${bin}:${process.env.PATH}`
	env.MICO_HOOK_LOG = log
	mkdirSync(join(repo, 'scripts'), { recursive: true })
	mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true })
	mkdirSync(join(repo, 'node_modules', '.store'), { recursive: true })
	mkdirSync(bin)
	try {
		writeFileSync(join(repo, 'bun.lock'), 'old-lock\n')
		writeFileSync(join(repo, 'revision.txt'), 'old\n')
		writeFileSync(
			join(repo, 'node_modules', '.bin', 'vite'),
			'#!/bin/sh\nIFS= read -r revision < revision.txt\nprintf \'vite %s %s\\n\' "$revision" "$*" >> "$MICO_HOOK_LOG"\n[ "$MICO_HOOK_FAIL" != \'vite\' ]\n',
			{ mode: 0o755 },
		)
		writeFileSync(join(repo, 'node_modules', '.store', 'dependency'), 'present')
		symlinkSync('.store/dependency', join(repo, 'node_modules', 'dependency'))
		writeFileSync(
			join(bin, 'bun'),
			`#!/bin/sh
IFS= read -r revision < revision.txt
case "$1" in
	check)
		printf 'bun-check %s %s\\n' "$revision" "$*" >> "$MICO_HOOK_LOG"
		[ "$MICO_HOOK_FAIL" != 'check' ]
		;;
	scripts/run-tests.ts)
		printf 'tests %s %s\\n' "$revision" "$2" >> "$MICO_HOOK_LOG"
		[ "$MICO_HOOK_FAIL" != 'integration' ]
		;;
	*)
		exit 99
		;;
esac
`,
			{ mode: 0o755 },
		)
		writeFileSync(
			join(bin, 'osv-scanner'),
			'#!/bin/sh\nfor arg in "$@"; do case "$arg" in --lockfile=*) file=$(printf \'%s\' "$arg" | cut -c12-) ;; esac; done\nIFS= read -r lock < "$file"\nprintf \'osv %s\\n\' "$lock" >> "$MICO_HOOK_LOG"\n[ "$MICO_HOOK_FAIL" != osv ]\n',
			{ mode: 0o755 },
		)
		const git = (...args: string[]) =>
			execFileSync('git', args, { cwd: repo, encoding: 'utf8', env })
		git('init', '-q')
		git('add', 'bun.lock', 'revision.txt')
		git(
			'-c',
			'core.hooksPath=/dev/null',
			'-c',
			'commit.gpgsign=false',
			'-c',
			'user.name=Test',
			'-c',
			'user.email=test@example.invalid',
			'commit',
			'-qm',
			'fixture',
		)
		const oid = git('rev-parse', 'HEAD').trim()
		writeFileSync(join(repo, 'bun.lock'), 'new-lock\n')
		writeFileSync(join(repo, 'revision.txt'), 'new\n')
		git('add', 'bun.lock', 'revision.txt')
		git(
			'-c',
			'core.hooksPath=/dev/null',
			'-c',
			'commit.gpgsign=false',
			'-c',
			'user.name=Test',
			'-c',
			'user.email=test@example.invalid',
			'commit',
			'-qm',
			'next revision',
		)
		writeFileSync(join(repo, 'bun.lock'), 'old-lock\n')
		writeFileSync(join(repo, 'revision.txt'), 'dirty\n')
		const input = `refs/heads/main ${oid} refs/heads/main ${'0'.repeat(40)}\n`
		const hook = (failure?: string) =>
			spawnSync('sh', [prePush], {
				cwd: repo,
				input,
				encoding: 'utf8',
				env: { ...env, ...(failure ? { MICO_HOOK_FAIL: failure } : {}) },
			})
		const success = hook()
		assert.equal(success.status, 0, success.stderr)
		assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
			'bun-check old check --no-script',
			'vite old build',
			'tests old integration',
			'osv old-lock',
		])
		assert.equal(readlinkSync(join(repo, 'node_modules', 'dependency')), '.store/dependency')
		assert.equal(readFileSync(join(repo, 'node_modules', 'dependency'), 'utf8'), 'present')
		for (const failure of ['check', 'vite', 'integration', 'osv']) {
			const rejected = hook(failure)
			assert.notEqual(rejected.status, 0, `${failure} must block the push`)
		}
		writeFileSync(log, '')
		writeFileSync(join(repo, 'bun.lock'), 'new-lock\n')
		const mismatch = hook()
		assert.notEqual(mismatch.status, 0)
		assert.match(mismatch.stderr, /installed dependencies do not match/)
		assert.equal(readFileSync(log, 'utf8').trim(), 'osv old-lock')
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})
