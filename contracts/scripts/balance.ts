import { ethers } from "hardhat";

/** Prints the tBNB balance of the deployer plus any comma-separated EXTRA_ADDRESSES. Read-only. */
async function main() {
  const [d] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();
  const addrs = [d.address, ...(process.env.EXTRA_ADDRESSES ?? "").split(",").filter(Boolean)];
  for (const a of addrs) {
    console.log(`chain ${chainId} ${a} ${ethers.formatEther(await ethers.provider.getBalance(a))} tBNB`);
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
