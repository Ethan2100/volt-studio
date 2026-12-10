// A flappy-bird style game: space to flap, dodge the pipes
#html
canvas 160, 240
let by = 100
let vy = 0
let px = 160
let gap = 90
let score = 0
let dead = false
every frame {
  paint "#70c5ce"
  if not dead {
    vy += 1
    by += vy
    px -= 2
    if px < -20 { px = 160 gap = random(40, 150) score += 1 }
    if held("space") or held("up") { vy = -6 }
    if by > 230 or by < 0 { dead = true }
    if px < 40 and px > 10 and (by < gap or by > gap + 60) { dead = true }
  }
  box px, 0, 20, gap color "#2e8b57"
  box px, gap + 60, 20, 240 color "#2e8b57"
  circle 30, by, 6 color "#ffd23f"
  write "Score " + score at 4, 4
  if dead { write "Game over" at 80, 110 centered }
}
