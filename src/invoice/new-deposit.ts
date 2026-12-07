import { DepositUnavailableError, type ChainAdapter, type NewDeposit } from "../chains/adapter.js";

/** The chain's new deposit, or why none can be made now (any other error is thrown). */
export async function newDepositOrUnavailable(chain: Pick<ChainAdapter, "newDeposit">): Promise<NewDeposit | DepositUnavailableError> {
  try {
    return await chain.newDeposit();
  } catch (error) {
    if (!(error instanceof DepositUnavailableError)) throw error;
    console.warn(error.message);
    return error;
  }
}
