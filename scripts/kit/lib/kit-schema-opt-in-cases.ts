import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getManifest, type SchemaFixtures, sqlNames } from './kit-schema-self-test'
import type { SelfTestSuite } from './self-test'

/** Opt-in sets appended to a fresh default (`core,audit`) Product: `oidc_provider`, `login_addresses`, `instructions`, `otel_traces`, `otel_metric_losses`, `oidc_subjects`, `oidc_sessions`, `oidc_session_auth_time`, `passkeys`. */
export function testOptInSets(
  suite: SelfTestSuite,
  fx: SchemaFixtures,
  defaultApp: string,
  defaultSeed: string,
  seed: (dir: string, ...args: string[]) => unknown,
) {
  const { copy, inventory } = fx

  const oidc = copy(defaultApp, 'case2-oidc')
  suite.test('2o OIDC password evidence omitted by default', () =>
    assert.equal(getManifest(oidc).modules.better_auth_oidc_fresh_login?.productFile, undefined),
  )
  suite.test('2o OIDC opt-in appends provider and password evidence in order', () => {
    seed(oidc, '--modules', 'core,audit,oidc_provider')
    const { modules: rows } = getManifest(oidc)
    const provider = rows.better_auth_oidc_provider?.productFile
    const evidence = rows.better_auth_oidc_fresh_login?.productFile
    assert.ok(provider && evidence && provider < evidence)
    inventory(oidc, defaultSeed, 'core,audit,oidc_provider')
  })

  const instructions = copy(defaultApp, 'case2-instructions')
  suite.test('2i instruction history omitted without opt-in', () => {
    seed(instructions)
    assert.equal(getManifest(instructions).modules.instruction_history, undefined)
    assert.equal(getManifest(instructions).modules.instruction_trials, undefined)
    assert.equal(getManifest(instructions).modules.instruction_selection, undefined)
  })
  suite.test('2i instructions opt-in appends its modules', () => {
    const db = new Database(':memory:')
    try {
      const applied = sqlNames(join(instructions, 'migrations'))
      for (const file of applied)
        db.exec(readFileSync(join(instructions, 'migrations', file), 'utf8'))
      seed(instructions, '--modules', 'core,audit,instructions')
      const added = sqlNames(join(instructions, 'migrations')).filter(
        (file) => !applied.includes(file),
      )
      assert.equal(added.length, 3)
      const files = added.map((file) => join('migrations', file))
      const { modules } = getManifest(instructions)
      assert.deepEqual(
        [
          modules.instruction_history?.productFile,
          modules.instruction_trials?.productFile,
          modules.instruction_selection?.productFile,
        ],
        files,
      )
      for (const file of files) db.exec(readFileSync(join(instructions, file), 'utf8'))
      assert.deepEqual(db.query('SELECT count(*) AS n FROM kit_instruction_revisions').get(), {
        n: 0,
      })
      assert.deepEqual(db.query('SELECT count(*) AS n FROM kit_instruction_trials').get(), {
        n: 0,
      })
      assert.deepEqual(db.query('SELECT count(*) AS n FROM kit_instruction_selections').get(), {
        n: 0,
      })
      assert.deepEqual(db.query('SELECT count(*) AS n FROM kit_instruction_defaults').get(), {
        n: 0,
      })
      assert.deepEqual(db.query('SELECT count(*) AS n FROM kit_instruction_pins').get(), {
        n: 0,
      })
      inventory(instructions, defaultSeed, 'core,audit,instructions')
    } finally {
      db.close()
    }
  })

  const traces = copy(defaultApp, 'case2-otel-traces')
  suite.test('2t OTel trace spans omitted without opt-in', () => {
    seed(traces, '--modules', 'core,audit,otel')
    assert.ok(getManifest(traces).modules.otel?.productFile)
    assert.equal(getManifest(traces).modules.otel_traces, undefined)
  })
  suite.test('2t otel_traces opt-in appends only the span table after otel', () => {
    const db = new Database(':memory:')
    try {
      const applied = sqlNames(join(traces, 'migrations'))
      for (const file of applied) db.exec(readFileSync(join(traces, 'migrations', file), 'utf8'))
      seed(traces, '--modules', 'core,audit,otel,otel_traces')
      const added = sqlNames(join(traces, 'migrations')).filter((file) => !applied.includes(file))
      assert.equal(added.length, 1)
      const { modules } = getManifest(traces)
      assert.equal(modules.otel_traces?.productFile, join('migrations', added[0]!))
      assert.ok(
        modules.otel?.productFile && modules.otel.productFile < join('migrations', added[0]!),
      )
      db.exec(readFileSync(join(traces, 'migrations', added[0]!), 'utf8'))
      assert.deepEqual(db.query('SELECT count(*) AS n FROM otel_spans').get(), { n: 0 })
      inventory(traces, defaultSeed, 'core,audit,otel,otel_traces')
    } finally {
      db.close()
    }
  })

  const losses = copy(defaultApp, 'case2-otel-metric-losses')
  suite.test('2m otel_metric_losses opt-in appends only the loss table after otel', () => {
    const db = new Database(':memory:')
    try {
      seed(losses, '--modules', 'core,audit,otel')
      assert.equal(getManifest(losses).modules.otel_metric_losses, undefined)
      const applied = sqlNames(join(losses, 'migrations'))
      for (const file of applied) db.exec(readFileSync(join(losses, 'migrations', file), 'utf8'))
      seed(losses, '--modules', 'core,audit,otel,otel_metric_losses')
      const added = sqlNames(join(losses, 'migrations')).filter((file) => !applied.includes(file))
      assert.equal(added.length, 1)
      const { modules } = getManifest(losses)
      assert.equal(modules.otel_metric_losses?.productFile, join('migrations', added[0]!))
      db.exec(readFileSync(join(losses, 'migrations', added[0]!), 'utf8'))
      assert.deepEqual(db.query('SELECT count(*) AS n FROM otel_metric_losses').get(), { n: 0 })
      // Plus the provenance column on the `otel` set's points.
      assert.deepEqual(
        db
          .query("SELECT dflt_value FROM pragma_table_info('otel_metrics') WHERE name = ?")
          .get('loss_tracked'),
        { dflt_value: '0' },
      )
      inventory(losses, defaultSeed, 'core,audit,otel,otel_metric_losses')
    } finally {
      db.close()
    }
  })

  const subjects = copy(defaultApp, 'case2-oidc-subjects')
  suite.test('2s oidc_subjects opt-in appends only the binding table', () => {
    const db = new Database(':memory:')
    try {
      seed(subjects)
      assert.equal(getManifest(subjects).modules.oidc_subjects, undefined)
      const applied = sqlNames(join(subjects, 'migrations'))
      for (const file of applied) db.exec(readFileSync(join(subjects, 'migrations', file), 'utf8'))
      seed(subjects, '--modules', 'core,audit,oidc_subjects')
      const added = sqlNames(join(subjects, 'migrations')).filter((file) => !applied.includes(file))
      assert.equal(added.length, 1)
      const { modules } = getManifest(subjects)
      assert.equal(modules.oidc_subjects?.productFile, join('migrations', added[0]!))
      db.exec(readFileSync(join(subjects, 'migrations', added[0]!), 'utf8'))
      assert.deepEqual(db.query('SELECT count(*) AS n FROM oidc_subject').get(), { n: 0 })
      inventory(subjects, defaultSeed, 'core,audit,oidc_subjects')
    } finally {
      db.close()
    }
  })

  const sessions = copy(defaultApp, 'case2-oidc-sessions')
  suite.test('2v oidc_sessions opt-in appends only the session tracking table', () => {
    const db = new Database(':memory:')
    try {
      seed(sessions, '--modules', 'core,audit,oidc_subjects')
      assert.equal(getManifest(sessions).modules.oidc_sessions, undefined)
      const applied = sqlNames(join(sessions, 'migrations'))
      for (const file of applied) db.exec(readFileSync(join(sessions, 'migrations', file), 'utf8'))
      seed(sessions, '--modules', 'core,audit,oidc_subjects,oidc_sessions')
      const added = sqlNames(join(sessions, 'migrations')).filter((file) => !applied.includes(file))
      assert.equal(added.length, 1)
      const { modules } = getManifest(sessions)
      assert.equal(modules.oidc_sessions?.productFile, join('migrations', added[0]!))
      db.exec(readFileSync(join(sessions, 'migrations', added[0]!), 'utf8'))
      assert.deepEqual(db.query('SELECT count(*) AS n FROM oidc_session').get(), { n: 0 })
      inventory(sessions, defaultSeed, 'core,audit,oidc_subjects,oidc_sessions')
    } finally {
      db.close()
    }
  })

  const authTime = copy(defaultApp, 'case2-oidc-session-auth-time')
  suite.test('2x oidc_session_auth_time upgrades a tracked Product only when selected', () => {
    const db = new Database(':memory:')
    const tracked = 'core,audit,oidc_subjects,oidc_sessions'
    try {
      seed(authTime, '--modules', tracked)
      const applied = sqlNames(join(authTime, 'migrations'))
      for (const file of applied) db.exec(readFileSync(join(authTime, 'migrations', file), 'utf8'))
      // A routine sync of the recorded sets adds nothing.
      seed(authTime)
      assert.deepEqual(sqlNames(join(authTime, 'migrations')), applied)
      db.exec(`INSERT INTO oidc_session VALUES ('s', 'i', 'u', 'sid', 100, 100000)`)
      seed(authTime, '--modules', `${tracked},oidc_session_auth_time`)
      const added = sqlNames(join(authTime, 'migrations')).filter((file) => !applied.includes(file))
      assert.equal(added.length, 1)
      db.exec(readFileSync(join(authTime, 'migrations', added[0]!), 'utf8'))
      assert.deepEqual(db.query('SELECT session_id, auth_time FROM oidc_session').all(), [
        { session_id: 's', auth_time: null },
      ])
      inventory(authTime, defaultSeed, `${tracked},oidc_session_auth_time`)
    } finally {
      db.close()
    }
  })

  const passkeys = copy(defaultApp, 'case2-passkeys')
  suite.test('2w passkeys opt-in appends only the credential table', () => {
    const db = new Database(':memory:')
    try {
      seed(passkeys)
      assert.equal(getManifest(passkeys).modules.passkeys, undefined)
      const applied = sqlNames(join(passkeys, 'migrations'))
      for (const file of applied) db.exec(readFileSync(join(passkeys, 'migrations', file), 'utf8'))
      seed(passkeys, '--modules', 'core,audit,passkeys')
      const added = sqlNames(join(passkeys, 'migrations')).filter((file) => !applied.includes(file))
      assert.equal(added.length, 1)
      const { modules } = getManifest(passkeys)
      assert.equal(modules.passkeys?.productFile, join('migrations', added[0]!))
      db.exec(readFileSync(join(passkeys, 'migrations', added[0]!), 'utf8'))
      assert.deepEqual(db.query('SELECT count(*) AS n FROM passkey').get(), { n: 0 })
      inventory(passkeys, defaultSeed, 'core,audit,passkeys')
    } finally {
      db.close()
    }
  })

  const addresses = copy(defaultApp, 'case2-login-addresses')
  suite.test('2l login addresses omitted without opt-in', () => {
    seed(addresses)
    assert.equal(getManifest(addresses).modules.login_addresses, undefined)
  })
  suite.test(
    '2l login addresses opt-in appends its two files, reserving existing primaries',
    () => {
      const db = new Database(':memory:')
      try {
        const applied = sqlNames(join(addresses, 'migrations'))
        for (const file of applied)
          db.exec(readFileSync(join(addresses, 'migrations', file), 'utf8'))
        db.exec(
          "INSERT INTO \"user\" (id, name, email, created_at, updated_at) VALUES ('u-1', 'One', ' One@Example.test', 0, 0)",
        )
        seed(addresses, '--modules', 'core,audit,login_addresses')
        const added = sqlNames(join(addresses, 'migrations')).filter(
          (file) => !applied.includes(file),
        )
        assert.equal(added.length, 2)
        const [ownership, requests] = added.map((file) => join('migrations', file))
        const { modules: rows } = getManifest(addresses)
        assert.equal(rows.login_addresses?.productFile, ownership)
        assert.equal(rows.login_address_requests?.productFile, requests)
        for (const file of [ownership!, requests!])
          db.exec(readFileSync(join(addresses, file), 'utf8'))
        assert.deepEqual(db.query('SELECT address, user_id, kind FROM login_address').all(), [
          { address: 'one@example.test', user_id: 'u-1', kind: 'primary' },
        ])
        assert.deepEqual(db.query('SELECT count(*) AS n FROM login_address_request').get(), {
          n: 0,
        })
        inventory(addresses, defaultSeed, 'core,audit,login_addresses')
      } finally {
        db.close()
      }
    },
  )
}
