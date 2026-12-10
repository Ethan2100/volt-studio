// A stopwatch with start, stop and reset buttons using every 1s.
#html
let secs = 0
let running = false
title "Stopwatch"
every 1s { if running { secs += 1
  go currentPage() } }
page "Watch" {
  print "Time: " + secs + "s"
  button "Start" { running = true }
  button "Stop" { running = false }
  button "Reset" { secs = 0
    go "Watch" }
}
