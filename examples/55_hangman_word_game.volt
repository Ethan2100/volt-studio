// Hangman: guess the letters of a hidden word
#html
title "Hangman"
let word = "volt"
let guessed = []
let wrong = 0
let letter = ""
fn masked() {
  let out = ""
  for each ch in split(word, "") {
    if contains(guessed, ch) { out += ch } else { out += "_" }
    out += " "
  }
  return out
}
field letter "Letter"
button "Guess" {
  let l = lower(trim(letter))
  if length(l) == 1 and not contains(guessed, l) {
    add l to guessed
    if not contains(split(word, ""), l) { wrong += 1 }
  }
  letter = ""
  clear
  show masked() + "  wrong: " + wrong
}
show masked()
