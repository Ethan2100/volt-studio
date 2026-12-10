// Tic-tac-toe for two players on a 3x3 board stored in a list.
#html
let board = ["", "", "", "", "", "", "", "", ""]
let myTurn = "X"
fn winner() {
  let lines = ["012", "345", "678", "036", "147", "258", "048", "246"]
  for each l in lines {
    let a = board[number(part(l, 0, 1))]
    let b = board[number(part(l, 1, 1))]
    let c = board[number(part(l, 2, 1))]
    if a != "" and a == b and b == c { return a }
  }
  return ""
}
page "Game" {
  row 3 {
    let i = 0
    while i < 9 {
      let idx = i
      button board[idx] + "·" {
        if board[idx] == "" and winner() == "" {
          board[idx] = myTurn
          if myTurn == "X" { myTurn = "O" } else { myTurn = "X" }
          go "Game"
        }
      }
      i += 1
    }
  }
  print "Winner: " + winner()
}
