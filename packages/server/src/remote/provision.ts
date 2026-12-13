import { provisionAccount } from "./account-directory.js";

async function provision() {
const file = process.env.FABRIC_ACCOUNT_FILE;
const email = process.env.FABRIC_ACCOUNT_EMAIL;
if (!file || !email || process.stdin.isTTY) throw new Error("Set FABRIC_ACCOUNT_FILE and FABRIC_ACCOUNT_EMAIL and pipe the password on stdin");
let password = "";
for await (const chunk of process.stdin) password += chunk;
await provisionAccount(file,email,password.replace(/\r?\n$/, ""));

}
void provision().catch(error=>{console.error(error.message);process.exitCode=1;});
