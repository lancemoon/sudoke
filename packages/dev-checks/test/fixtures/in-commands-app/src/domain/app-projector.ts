export const APP_PROJECTOR = {
  initTables: ['items'],
  preservedTables: [],
  rules: (on) => on.tables({ writes: ['items'] }, () => {
    on('item.created', async () => {})
  }),
}
