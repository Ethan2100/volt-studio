// A tip calculator with buttons that change the bill and the tip.
#html
let bill = 50
let tip = 10
let people = 2
fn each() { return (bill + bill * tip / 100) / people }
page "Tip" {
  slider bill "Bill" from 0 to 500
  slider tip "Tip (%)" from 0 to 25
  slider people "People" from 1 to 10
  show "Each pays: " + each()
}
