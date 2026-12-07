import { DepositUnavailableError, type ChainAdapter, type NewDeposit } from "../chains/adapter.js";

export async function newDepositOrUnavailable(chain: Pick<ChainAdapter, "newDeposit">): Promise<NewDeposit | DepositUnavailableError> {
  try {
    return await chain.newDeposit();
  } catch (error) {
    if (!(error instanceof DepositUnavailableError)) throw error;
    console.warn(error.message);
    return error;
  }
}
