// Bank accounts with a struct type and deposit/withdraw buttons
#html
Account = type { owner: string, balance: int }
let accts = []
add Account { owner: "Ann", balance: 100 } to accts
add Account { owner: "Bo", balance: 50 } to accts
let msg = ""
fn deposit(i, n) { accts[i].balance += n }
fn withdraw(i, n) {
  if accts[i].balance >= n { accts[i].balance -= n } else { msg = "Not enough money" }
}
fn render() {
  clear
  for each a in accts { print a.owner + ": " + a.balance }
  if msg != "" { print msg }
}
button "Ann +10" { deposit(0, 10) render() }
button "Bo -70" { withdraw(1, 70) render() }
render()
