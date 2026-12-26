// Runs inside Electron's utilityProcess: can the core's storage stack (node:sqlite with FTS5 trigram) run here?
import { DatabaseSync } from 'node:sqlite'

const result = { node: process.versions.node, sqlite: null, fts5Trigram: false, ok: false }
try {
  const db = new DatabaseSync(':memory:')
  result.sqlite = db.prepare('select sqlite_version() as v').get().v
  db.exec("create virtual table t using fts5(body, tokenize='trigram')")
  db.prepare('insert into t(body) values (?)').run('桌面应用外壳原型')
  result.fts5Trigram = db.prepare("select count(*) as n from t where t match '应用外'").get().n === 1
  db.close()
  result.ok = result.fts5Trigram
} catch (error) {
  result.error = String(error)
}
process.parentPort.postMessage(result)
