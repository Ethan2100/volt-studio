// Convert between kilometres and miles with a toggle button.
#html
let unit = "km"
let amount = 10
page "Convert" {
  choose unit "From" from ["km", "miles", "m"]
  slider amount "Amount" from 0 to 100
  let out = amount
  if unit == "km" { out = amount * 0.621 }
  if unit == "miles" { out = amount * 1.609 }
  print "Result: " + out
}
