// A tiny shop with a shopping cart: add items, see the running total.
#html
title "Shop"
Item = type { name: string, price: float, qty: int }
let cart = []
let total = 0.0
fn recount() {
  total = 0.0
  for each it in cart { total += it.price * it.qty }
}
fn addItem(n, cost) {
  let i = 0
  let found = false
  while i < length(cart) {
    if cart[i].name == n { cart[i].qty += 1
      found = true }
    i += 1
  }
  if not found { add Item { name: n, price: cost, qty: 1 } to cart }
  recount()
}
page "Shop" {
  button "Latte $5" { addItem("Latte", 5)
    go "Shop" }
  button "Mocha $10" { addItem("Mocha", 10)
    go "Shop" }
  print "Total: $" + total
  print "Lines: " + length(cart)
  button "Checkout" {
    if total > 0 and confirm "Pay $" + total + "?" {
      cart = []
      recount()
      tell "Paid!"
      go "Shop"
    }
  }
}
