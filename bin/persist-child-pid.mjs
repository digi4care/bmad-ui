export async function persistChildPid(record, child, { writeRecord, stopTree, readRecord, removeRecord }) {
  record.pid = child.pid
  try {
    await writeRecord(record)
  } catch (writeError) {
    const rollbackErrors = []
    try {
      await stopTree(child)
    } catch (error) {
      rollbackErrors.push(error)
    }
    try {
      const current = await readRecord()
      if (
        current?.controlSecret === record.controlSecret &&
        (current.pid === null || current.pid === child.pid)
      ) {
        await removeRecord()
      }
    } catch (error) {
      rollbackErrors.push(error)
    }
    if (rollbackErrors.length) {
      throw new AggregateError([writeError, ...rollbackErrors], "Could not roll back failed PID record write", {
        cause: writeError,
      })
    }
    throw writeError
  }
}
