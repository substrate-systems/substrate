/** A Paddle transaction id, as the `_ptxn` query parameter of a checkout link carries it. */
export const PADDLE_TRANSACTION_ID = /^txn_[a-z0-9]{26}$/;

// Setup retains a checked return without leaving Paddle's automatic checkout trigger in the URL.
export const CHECKOUT_RETURN_PARAM = "checkout_return";
