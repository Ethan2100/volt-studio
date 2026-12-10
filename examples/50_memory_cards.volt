// A memory card matching game using a list of cards.
#html
let cards = ["A", "B", "A", "B"]
let shown = [false, false, false, false]
let first = -1
let moves = 0
page "Memory" {
  let i = 0
  while i < length(cards) {
    let idx = i
    if shown[idx] { button cards[idx] { } } else { button "?" {
      shown[idx] = true
      moves += 1
      if first == -1 { first = idx } else {
        if cards[first] != cards[idx] { tell "No match"
          shown[first] = false
          shown[idx] = false }
        first = -1
      }
      go "Memory"
    } }
    i += 1
  }
  print "Moves: " + moves
}
