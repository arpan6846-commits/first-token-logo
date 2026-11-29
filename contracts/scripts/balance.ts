import { ethers } from "hardhat";
async function main() {
  const [d] = await ethers.getSigners();
  const { chainId } = await ethers.provider.getNetwork();
  console.log(`chain ${chainId} deployer ${d.address} balance ${ethers.formatEther(await ethers.provider.getBalance(d.address))} tBNB`);
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });
