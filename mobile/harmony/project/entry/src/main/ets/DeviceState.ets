import { common } from '@kit.AbilityKit'
import { relationalStore } from '@kit.ArkData'

const MAX_ROW_LENGTH = 512 * 1024
const MAX_READ_LENGTH = 2 * 1024 * 1024
const CACHE_LIMIT = 128 * 1024 * 1024
const DRAFT_LIMIT = 16 * 1024 * 1024

interface RowOp {
  key: string
  value: string | null
}

interface RowRequest {
  host: string
  table: string
  action: string
  keys?: string[]
  ops?: RowOp[]
}

interface PrivateItem {
  key: string
  value?: string | null
}

export class DeviceState {
  private readonly context: common.UIAbilityContext
  private opening?: Promise<relationalStore.RdbStore>
  private pending: Promise<string> = Promise.resolve('')

  constructor(context: common.UIAbilityContext) {
    this.context = context
  }

  private async open(): Promise<relationalStore.RdbStore> {
    const db = await relationalStore.getRdbStore(this.context, {
      name: 'orca-device-state.db', securityLevel: relationalStore.SecurityLevel.S4, encrypt: true
    })
    await db.executeSql('CREATE TABLE IF NOT EXISTS rows (host TEXT, bucket TEXT, name TEXT, value TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (host, bucket, name))')
    await db.executeSql('CREATE TABLE IF NOT EXISTS private_items (name TEXT PRIMARY KEY, value TEXT NOT NULL)')
    return db
  }

  private run(work: (db: relationalStore.RdbStore) => Promise<string>): Promise<string> {
    const result = this.pending.then(async () => {
      if (!this.opening) {
        this.opening = this.open().catch(() => {
          this.opening = undefined
          throw new Error('Device store unavailable')
        })
      }
      return work(await this.opening)
    })
    this.pending = result.catch(() => '')
    return result
  }

  private async value(db: relationalStore.RdbStore, sql: string, args: string[]): Promise<string | null> {
    const result = await db.querySql(sql, args)
    try {
      return result.goToFirstRow() ? result.getString(0) : null
    } finally {
      result.close()
    }
  }

  rows(json: string): Promise<string> {
    const request = JSON.parse(json) as RowRequest
    if (!/^[A-Za-z0-9_-]{43}$/.test(request.host) || !['cache', 'draft'].includes(request.table)) {
      throw new Error('Invalid row namespace')
    }
    return this.run((db) => request.action === 'read' ? this.readRows(db, request) : this.writeRows(db, request))
  }

  private async readRows(db: relationalStore.RdbStore, request: RowRequest): Promise<string> {
    const keys = request.keys ?? []
    const values: (string | null)[] = []
    const deferred: number[] = []
    let length = 0
    for (const key of keys) {
      if (length + MAX_ROW_LENGTH > MAX_READ_LENGTH) {
        deferred.push(values.length)
        values.push(null)
      } else {
        const value = await this.value(db, 'SELECT value FROM rows WHERE host = ? AND bucket = ? AND name = ?',
          [request.host, request.table, key])
        values.push(value)
        length += value?.length ?? 0
      }
    }
    return JSON.stringify({ values: values, deferred: deferred })
  }

  private async writeRows(db: relationalStore.RdbStore, request: RowRequest): Promise<string> {
    const ops = request.ops ?? []
    for (const op of ops) {
      if (op.value !== null && (op.value.length > MAX_ROW_LENGTH || !/^[A-Za-z0-9+/]*={0,2}$/.test(op.value))) {
        return JSON.stringify({ written: false, refusal: 'too-large' })
      }
    }
    const scope = [request.host, request.table]
    const limit = request.table === 'cache' ? CACHE_LIMIT : DRAFT_LIMIT
    db.beginTransaction()
    try {
      for (const op of ops) {
        if (op.value === null) {
          await db.executeSql('DELETE FROM rows WHERE host = ? AND bucket = ? AND name = ?', [...scope, op.key])
        } else {
          await db.executeSql('INSERT OR REPLACE INTO rows VALUES (?, ?, ?, ?, ?)',
            [...scope, op.key, op.value, op.value.length])
        }
      }
      const size = Number(await this.value(db, 'SELECT CAST(COALESCE(SUM(size), 0) AS TEXT) FROM rows WHERE host = ? AND bucket = ?', scope))
      if (size > limit) {
        if (request.table === 'draft') {
          db.rollBack()
          return JSON.stringify({ written: false, refusal: 'over-cap' })
        }
        await db.executeSql('DELETE FROM rows WHERE rowid IN (SELECT id FROM (SELECT rowid AS id, SUM(size) OVER (ORDER BY rowid DESC) AS kept FROM rows WHERE host = ? AND bucket = ?) WHERE kept > ?)',
          [...scope, limit])
      }
      db.commit()
      return JSON.stringify({ written: true })
    } catch {
      db.rollBack()
      throw new Error('Could not write device rows')
    }
  }

  wipe(host: string, bucket: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(host) || !['', 'cache'].includes(bucket)) {
      throw new Error('Invalid row namespace')
    }
    return this.run(async (db) => {
      if (bucket) {
        await db.executeSql('DELETE FROM rows WHERE host = ? AND bucket = ?', [host, bucket])
      } else {
        await db.executeSql('DELETE FROM rows WHERE host = ?', [host])
      }
      return ''
    })
  }

  privateItem(json: string): Promise<string> {
    const item = JSON.parse(json) as PrivateItem
    if (!item.key || item.key.length > 512 || (item.value?.length ?? 0) > MAX_ROW_LENGTH) {
      throw new Error('Invalid private item')
    }
    return this.run(async (db) => {
      if (item.value === undefined) {
        const value = await this.value(db, 'SELECT value FROM private_items WHERE name = ?', [item.key])
        return JSON.stringify(value)
      }
      if (item.value === null) {
        await db.executeSql('DELETE FROM private_items WHERE name = ?', [item.key])
      } else {
        await db.executeSql('INSERT OR REPLACE INTO private_items VALUES (?, ?)', [item.key, item.value])
      }
      return ''
    })
  }
}
