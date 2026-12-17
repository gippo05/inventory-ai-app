module order_refund_lock {
  type FulfillmentStatus = Reserved | Fulfilled | Cancelled
  type RequestStatus = Pending | Approved | Rejected

  type RefundReq = {
    id: int,
    amount: int,
    status: RequestStatus,
  }

  pure val ORDER_TOTAL = 100
  pure val MAX_REQS = 3

  var fulfillmentStatus: FulfillmentStatus
  var paidAmount: int
  var refundedAmount: int
  var nextReqId: int
  var requests: int -> RefundReq

  val paidWithinTotal = paidAmount >= 0 and paidAmount <= ORDER_TOTAL
  val refundWithinPaid = refundedAmount >= 0 and refundedAmount <= paidAmount
  val approvedMatchesRefunded =
    requests.keys().fold(0, (acc, id) =>
      if (requests.get(id).status == Approved) acc + requests.get(id).amount else acc
    ) == refundedAmount
  val allInvariants = paidWithinTotal and refundWithinPaid and approvedMatchesRefunded

  action init = all {
    fulfillmentStatus' = Reserved,
    paidAmount' = 0,
    refundedAmount' = 0,
    nextReqId' = 1,
    requests' = Map(),
  }

  action recordPayment(amount: int): bool = all {
    fulfillmentStatus != Cancelled,
    amount > 0,
    paidAmount + amount <= ORDER_TOTAL,
    paidAmount' = paidAmount + amount,
    fulfillmentStatus' = fulfillmentStatus,
    refundedAmount' = refundedAmount,
    nextReqId' = nextReqId,
    requests' = requests,
  }

  action fulfillOrder: bool = all {
    fulfillmentStatus == Reserved,
    fulfillmentStatus' = Fulfilled,
    paidAmount' = paidAmount,
    refundedAmount' = refundedAmount,
    nextReqId' = nextReqId,
    requests' = requests,
  }

  action cancelOrder: bool = all {
    fulfillmentStatus == Reserved,
    fulfillmentStatus' = Cancelled,
    paidAmount' = paidAmount,
    refundedAmount' = refundedAmount,
    nextReqId' = nextReqId,
    requests' = requests,
  }

  action requestRefund(amount: int): bool = all {
    nextReqId <= MAX_REQS,
    amount > 0,
    amount <= paidAmount - refundedAmount,
    requests' = requests.put(nextReqId, { id: nextReqId, amount: amount, status: Pending }),
    nextReqId' = nextReqId + 1,
    fulfillmentStatus' = fulfillmentStatus,
    paidAmount' = paidAmount,
    refundedAmount' = refundedAmount,
  }

  action approveRefund(reqId: int): bool = all {
    reqId.in(requests.keys()),
    requests.get(reqId).status == Pending,
    refundedAmount + requests.get(reqId).amount <= paidAmount,
    requests' = requests.put(reqId, { ...requests.get(reqId), status: Approved }),
    refundedAmount' = refundedAmount + requests.get(reqId).amount,
    fulfillmentStatus' = fulfillmentStatus,
    paidAmount' = paidAmount,
    nextReqId' = nextReqId,
  }

  action rejectRefund(reqId: int): bool = all {
    reqId.in(requests.keys()),
    requests.get(reqId).status == Pending,
    requests' = requests.put(reqId, { ...requests.get(reqId), status: Rejected }),
    refundedAmount' = refundedAmount,
    fulfillmentStatus' = fulfillmentStatus,
    paidAmount' = paidAmount,
    nextReqId' = nextReqId,
  }

  action step = any {
    nondet amt = oneOf(Set(10, 25, 40, 50, 100))
    recordPayment(amt),
    fulfillOrder,
    cancelOrder,
    nondet reqAmt = oneOf(Set(10, 25, 40, 50, 100))
    requestRefund(reqAmt),
    nondet rid = oneOf(Set(1, 2, 3))
    approveRefund(rid),
    nondet rid2 = oneOf(Set(1, 2, 3))
    rejectRefund(rid2),
  }

  run twoPendingRequestsSerializedByParentLockTest = {
    init
      .then(recordPayment(60))
      .then(requestRefund(40))
      .then(requestRefund(40))
      .then(approveRefund(1))
      .then(all {
        assert(refundedAmount == 40),
        assert(allInvariants),
        rejectRefund(2),
      })
      .then(all {
        assert(refundedAmount == 40),
        assert(allInvariants),
        fulfillOrder,
      })
  }
}
