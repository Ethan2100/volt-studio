// A small quiz that keeps score with buttons for each answer.
#html
let score = 0
fn q(a, b) {
  let r = ask a
  if r == b { score += 1 }
}
q("2+2?", "4")
q("Capital of Kenya?", "Nairobi")
print "Score " + score
