/**
 * The `holdingRoot` of a mint that carries no receipt: keccak256("woco.no-receipt.v1"). FROZEN.
 *
 * Ledger version 3 stores a fingerprint of the buyers' receipt values with every mint and refuses zero.
 * One fixed public value, never a random one: anybody can then see on the chain that a sale was made
 * without a receipt, where a random value could be a receipt WoCo made for itself. It can match no list of
 * receipt leaves: a list is a multiple of 32 bytes long, and these are 18.
 */
export const NO_RECEIPT_ROOT = "0xe94d68d71c9c7d71657d8ca3b448c7484b09060fc86572803d66b6b1d44e5d41";
