// A notepad whose text is saved between visits using saved().
#html
let note = saved("note", "")
field note "Your note" long {
  save "note", note
}
print "Saved automatically."
