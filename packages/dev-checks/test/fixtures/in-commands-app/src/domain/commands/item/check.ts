import { db } from '@sudoke/kernel'
// split across two literals — the runtime string is one SQL statement, the check must see it merged
export const readRaw = async (seq: number) =>
  (await db.prepare("select payload " + "from events where seq = ?").get(seq)) as { payload: string } | undefined
