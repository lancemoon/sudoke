import { db } from '@sudoke/kernel'
// the recorded misuse this check exists for: reading the ledger table directly, engine functions included
export const countLater = async (id: string, afterSeq: number) => {
  const row = (await db
    .prepare(`select count(*) as n from events where kind = 'domain' and aggregate_id = ? and seq > ? and json_extract(payload, '$.id') is not null`)
    .get(id, afterSeq)) as { n: number }
  return Number(row?.n ?? 0)
}
