module transaction_operation_scope {
  type TxStatus = Active | Settling | RollingBack | Committed | RolledBack
  type Channel = Inv | Sales
  type OpId = InvReceive | InvAdjust | InvRestock | SalesInspect | SalesComplete

  type Frame = {
    id: int,
    channel: Channel,
    op: OpId,
    prevVal: str,
    applied: bool,
    closed: bool,
  }

  pure def channelOf(op: OpId): Channel =
    match op {
      | InvReceive => Inv
      | InvAdjust => Inv
      | InvRestock => Inv
      | SalesInspect => Sales
      | SalesComplete => Sales
    }

  pure def opLabel(op: OpId): str =
    match op {
      | InvReceive => "inventory.receive-stock"
      | InvAdjust => "inventory.adjust-stock"
      | InvRestock => "inventory.restock-returned"
      | SalesInspect => "sales.inspect-return"
      | SalesComplete => "sales.complete-physical-sale"
    }

  pure val MAX_DEPTH = 3

  var txStatus: TxStatus
  var nextFrameId: int
  var stack: List[Frame]
  var activeHandleId: int
  var issuedHandles: Set[int]
  var closedHandles: Set[int]
  var invMarker: str
  var salesMarker: str
  var ambientInv: str
  var ambientSales: str
  var dbAborted: bool
  var cleanupPoisoned: bool
  var staleRejectionCount: int
  var overlapRejectionCount: int
  var unsafeRestoreCount: int
  var illegalQueryExecCount: int
  var unsafeSetupAfterCloseCount: int
  var commitErrorKind: str

  pure def topId(s: List[Frame]): int =
    if (s.length() == 0) 0 else s[s.length() - 1].id

  val invNoSilentCommitOnAbort =
    txStatus == Committed implies (not(dbAborted) and not(cleanupPoisoned) and stack.length() == 0)

  val invNoUnsafeRestoreAfterAbort =
    unsafeRestoreCount == 0

  val invActiveHandleMatchesTop =
    txStatus == Active implies activeHandleId == topId(stack)

  val invClosedHandlesDisjointFromActive =
    txStatus == Active implies not(closedHandles.contains(activeHandleId))

  val invCleanCommitRestoresAmbient =
    txStatus == Committed implies (invMarker == ambientInv and salesMarker == ambientSales)

  val invCommitErrorOnlyWhenNotAborted =
    commitErrorKind == "COMMIT_ERROR" implies not(dbAborted)

  val invHandlesClosedOutsideActive =
    txStatus != Active implies closedHandles == issuedHandles

  val invNoIllegalQueryExec =
    illegalQueryExecCount == 0

  val invNoSetupAfterClose =
    unsafeSetupAfterCloseCount == 0

  val allInvariants = all {
    invNoSilentCommitOnAbort,
    invNoUnsafeRestoreAfterAbort,
    invActiveHandleMatchesTop,
    invClosedHandlesDisjointFromActive,
    invCleanCommitRestoresAmbient,
    invCommitErrorOnlyWhenNotAborted,
    invHandlesClosedOutsideActive,
    invNoIllegalQueryExec,
    invNoSetupAfterClose,
  }

  action init = all {
    txStatus' = Active,
    nextFrameId' = 1,
    stack' = [],
    activeHandleId' = 0,
    issuedHandles' = Set(0),
    closedHandles' = Set(),
    invMarker' = "ambient-inv",
    salesMarker' = "ambient-sales",
    ambientInv' = "ambient-inv",
    ambientSales' = "ambient-sales",
    dbAborted' = false,
    cleanupPoisoned' = false,
    staleRejectionCount' = 0,
    overlapRejectionCount' = 0,
    unsafeRestoreCount' = 0,
    illegalQueryExecCount' = 0,
    unsafeSetupAfterCloseCount' = 0,
    commitErrorKind' = "NONE",
  }

  action executeQuery(handleId: int): bool = all {
    issuedHandles.contains(handleId),
    if (txStatus != Active or closedHandles.contains(handleId)) all {
      staleRejectionCount' = staleRejectionCount + 1,
      txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
      activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, overlapRejectionCount' = overlapRejectionCount,
      unsafeRestoreCount' = unsafeRestoreCount, illegalQueryExecCount' = illegalQueryExecCount,
      unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount, commitErrorKind' = commitErrorKind,
    } else if (cleanupPoisoned) all {
      txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
      activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
      commitErrorKind' = commitErrorKind,
    } else if (handleId != activeHandleId) all {
      overlapRejectionCount' = overlapRejectionCount + 1,
      txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
      activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      unsafeRestoreCount' = unsafeRestoreCount, illegalQueryExecCount' = illegalQueryExecCount,
      unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount, commitErrorKind' = commitErrorKind,
    } else all {
      txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
      activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
      commitErrorKind' = commitErrorKind,
    }
  }

  action enterScopeStart(handleId: int, op: OpId): bool = all {
    txStatus == Active,
    issuedHandles.contains(handleId),
    not(cleanupPoisoned),
    not(dbAborted),
    if (closedHandles.contains(handleId)) all {
      staleRejectionCount' = staleRejectionCount + 1,
      txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
      activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, overlapRejectionCount' = overlapRejectionCount,
      unsafeRestoreCount' = unsafeRestoreCount, illegalQueryExecCount' = illegalQueryExecCount,
      unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount, commitErrorKind' = commitErrorKind,
    } else if (handleId != activeHandleId) all {
      overlapRejectionCount' = overlapRejectionCount + 1,
      txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
      activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      unsafeRestoreCount' = unsafeRestoreCount, illegalQueryExecCount' = illegalQueryExecCount,
      unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount, commitErrorKind' = commitErrorKind,
    } else all {
      stack.length() < MAX_DEPTH,
      val ch = channelOf(op)
      val prev = if (ch == Inv) invMarker else salesMarker
      val frame = { id: nextFrameId, channel: ch, op: op, prevVal: prev, applied: false, closed: false }
      all {
        stack' = stack.append(frame),
        activeHandleId' = nextFrameId,
        issuedHandles' = issuedHandles.union(Set(nextFrameId)),
        nextFrameId' = nextFrameId + 1,
        invMarker' = invMarker, salesMarker' = salesMarker,
        txStatus' = txStatus, closedHandles' = closedHandles, ambientInv' = ambientInv, ambientSales' = ambientSales,
        dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
        overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
        illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
        commitErrorKind' = commitErrorKind,
      }
    }
  }

  action completeScopeSetup: bool = all {
    stack.length() > 0,
    val top = stack[stack.length() - 1]
    val rest = stack.slice(0, stack.length() - 1)
    all {
      not(top.applied),
      if (txStatus != Active or closedHandles.contains(top.id) or cleanupPoisoned) all {
        staleRejectionCount' = staleRejectionCount + 1,
        stack' = rest,
        activeHandleId' = if (txStatus == Active) topId(rest) else activeHandleId,
        closedHandles' = closedHandles.union(Set(top.id)),
        txStatus' = txStatus, nextFrameId' = nextFrameId, issuedHandles' = issuedHandles,
        invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
        dbAborted' = dbAborted, cleanupPoisoned' = cleanupPoisoned, overlapRejectionCount' = overlapRejectionCount,
        unsafeRestoreCount' = unsafeRestoreCount, illegalQueryExecCount' = illegalQueryExecCount,
        unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount, commitErrorKind' = commitErrorKind,
      } else all {
        val appliedFrame = { ...top, applied: true }
        all {
          stack' = rest.append(appliedFrame),
          invMarker' = if (top.channel == Inv) opLabel(top.op) else invMarker,
          salesMarker' = if (top.channel == Sales) opLabel(top.op) else salesMarker,
          txStatus' = txStatus, nextFrameId' = nextFrameId, activeHandleId' = activeHandleId,
          issuedHandles' = issuedHandles, closedHandles' = closedHandles,
          ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
          cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
          overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
          illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
          commitErrorKind' = commitErrorKind,
        }
      }
    }
  }

  action triggerDbAbort: bool = all {
    txStatus == Active,
    not(dbAborted),
    dbAborted' = true,
    txStatus' = txStatus, nextFrameId' = nextFrameId, stack' = stack,
    activeHandleId' = activeHandleId, issuedHandles' = issuedHandles, closedHandles' = closedHandles,
    invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
    cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
    overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
    illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
    commitErrorKind' = commitErrorKind,
  }

  action exitScopeNormal: bool = all {
    txStatus == Active,
    stack.length() > 0,
    val top = stack[stack.length() - 1]
    val rest = stack.slice(0, stack.length() - 1)
    all {
      top.applied,
      stack' = rest,
      activeHandleId' = topId(rest),
      closedHandles' = closedHandles.union(Set(top.id)),
      invMarker' = if (not(dbAborted) and top.channel == Inv) top.prevVal else invMarker,
      salesMarker' = if (not(dbAborted) and top.channel == Sales) top.prevVal else salesMarker,
      unsafeRestoreCount' = unsafeRestoreCount,
      txStatus' = txStatus, nextFrameId' = nextFrameId, issuedHandles' = issuedHandles,
      ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
      cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, illegalQueryExecCount' = illegalQueryExecCount,
      unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount, commitErrorKind' = commitErrorKind,
    }
  }

  action exitScopeCleanupFailure: bool = all {
    txStatus == Active,
    stack.length() > 0,
    not(dbAborted),
    val top = stack[stack.length() - 1]
    val rest = stack.slice(0, stack.length() - 1)
    all {
      top.applied,
      stack' = rest,
      activeHandleId' = topId(rest),
      closedHandles' = closedHandles.union(Set(top.id)),
      cleanupPoisoned' = true,
      txStatus' = txStatus, nextFrameId' = nextFrameId, issuedHandles' = issuedHandles,
      invMarker' = invMarker, salesMarker' = salesMarker, ambientInv' = ambientInv, ambientSales' = ambientSales,
      dbAborted' = dbAborted, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
      commitErrorKind' = commitErrorKind,
    }
  }

  action rejectRootCallback: bool = all {
    txStatus == Active,
    txStatus' = RollingBack,
    closedHandles' = issuedHandles,
    commitErrorKind' = if (dbAborted) "DB_ABORT" else "APP_ERROR",
    nextFrameId' = nextFrameId, stack' = stack, activeHandleId' = activeHandleId,
    issuedHandles' = issuedHandles, invMarker' = invMarker, salesMarker' = salesMarker,
    ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
    cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
    overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
    illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
  }

  action beginCommit: bool = all {
    txStatus == Active,
    if (stack.length() > 0 or cleanupPoisoned or dbAborted) all {
      txStatus' = RollingBack,
      closedHandles' = issuedHandles,
      commitErrorKind' = if (dbAborted) "DB_ABORT" else "SCOPE_ERROR",
      nextFrameId' = nextFrameId, stack' = stack, activeHandleId' = activeHandleId,
      issuedHandles' = issuedHandles, invMarker' = invMarker, salesMarker' = salesMarker,
      ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
      cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
    } else all {
      txStatus' = Settling,
      closedHandles' = issuedHandles,
      commitErrorKind' = commitErrorKind,
      nextFrameId' = nextFrameId, stack' = stack, activeHandleId' = activeHandleId,
      issuedHandles' = issuedHandles, invMarker' = invMarker, salesMarker' = salesMarker,
      ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
      cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
    }
  }

  action completeCommit(deferredCommitFails: bool): bool = all {
    txStatus == Settling,
    if (deferredCommitFails) all {
      txStatus' = RolledBack,
      commitErrorKind' = "COMMIT_ERROR",
      closedHandles' = issuedHandles,
      nextFrameId' = nextFrameId, stack' = stack, activeHandleId' = activeHandleId,
      issuedHandles' = issuedHandles, invMarker' = invMarker, salesMarker' = salesMarker,
      ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
      cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
    } else all {
      txStatus' = Committed,
      commitErrorKind' = "NONE",
      closedHandles' = issuedHandles,
      nextFrameId' = nextFrameId, stack' = stack, activeHandleId' = activeHandleId,
      issuedHandles' = issuedHandles, invMarker' = invMarker, salesMarker' = salesMarker,
      ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
      cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
      overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
      illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
    }
  }

  action completeRollback: bool = all {
    txStatus == RollingBack,
    txStatus' = RolledBack,
    closedHandles' = issuedHandles,
    commitErrorKind' = commitErrorKind,
    nextFrameId' = nextFrameId, stack' = stack, activeHandleId' = activeHandleId,
    issuedHandles' = issuedHandles, invMarker' = invMarker, salesMarker' = salesMarker,
    ambientInv' = ambientInv, ambientSales' = ambientSales, dbAborted' = dbAborted,
    cleanupPoisoned' = cleanupPoisoned, staleRejectionCount' = staleRejectionCount,
    overlapRejectionCount' = overlapRejectionCount, unsafeRestoreCount' = unsafeRestoreCount,
    illegalQueryExecCount' = illegalQueryExecCount, unsafeSetupAfterCloseCount' = unsafeSetupAfterCloseCount,
  }

  action step = any {
    nondet h = issuedHandles.oneOf()
    executeQuery(h),
    nondet h = issuedHandles.oneOf()
    nondet op = Set(InvReceive, InvAdjust, InvRestock, SalesInspect, SalesComplete).oneOf()
    enterScopeStart(h, op),
    completeScopeSetup,
    triggerDbAbort,
    exitScopeNormal,
    exitScopeCleanupFailure,
    rejectRootCallback,
    beginCommit,
    nondet defFail = Set(true, false).oneOf()
    completeCommit(defFail),
    completeRollback,
  }

  run nestedRestoreAndCommitTest = {
    init
      .then(enterScopeStart(0, SalesInspect))
      .then(completeScopeSetup)
      .then(enterScopeStart(1, InvRestock))
      .then(completeScopeSetup)
      .then(enterScopeStart(2, InvAdjust))
      .then(completeScopeSetup)
      .then(exitScopeNormal)
      .then(exitScopeNormal)
      .then(exitScopeNormal)
      .then(beginCommit)
      .then(completeCommit(false))
      .expect(txStatus == Committed and invMarker == "ambient-inv" and salesMarker == "ambient-sales")
  }

  run cleanupPoisonBlocksCommitTest = {
    init
      .then(enterScopeStart(0, InvReceive))
      .then(completeScopeSetup)
      .then(exitScopeCleanupFailure)
      .then(beginCommit)
      .then(completeRollback)
      .expect(txStatus == RolledBack and commitErrorKind == "SCOPE_ERROR")
  }

  run deferredCommitDistinctFromAbortTest = {
    init
      .then(enterScopeStart(0, InvReceive))
      .then(completeScopeSetup)
      .then(exitScopeNormal)
      .then(beginCommit)
      .then(completeCommit(true))
      .expect(txStatus == RolledBack and commitErrorKind == "COMMIT_ERROR")
  }

  run rootRejectClosesBeforeRollbackTest = {
    init
      .then(rejectRootCallback)
      .then(executeQuery(0))
      .then(completeRollback)
      .expect(txStatus == RolledBack and staleRejectionCount == 1)
  }

  run detachedSetupBlockedAfterCloseTest = {
    init
      .then(enterScopeStart(0, InvReceive))
      .then(beginCommit)
      .then(completeScopeSetup)
      .then(completeRollback)
      .expect(txStatus == RolledBack and staleRejectionCount == 1 and invMarker == "ambient-inv")
  }

  run staleAndOverlapQueryBlockedTest = {
    init
      .then(enterScopeStart(0, InvReceive))
      .then(completeScopeSetup)
      .then(executeQuery(0))
      .then(exitScopeNormal)
      .then(executeQuery(1))
      .then(beginCommit)
      .then(completeCommit(false))
      .expect(txStatus == Committed and overlapRejectionCount == 1 and staleRejectionCount == 1)
  }
}
