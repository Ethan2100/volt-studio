// Pong: a ball bouncing between two paddles on a canvas.
#html
canvas 320, 180
let px = 140
let bx = 160
let by = 90
let vx = 2
let vy = 2
let score = 0
every frame {
  if held("left") { px -= 3 }
  if held("right") { px += 3 }
  px = constrain(px, 0, 280)
  bx += vx
  by += vy
  if bx < 0 or bx > 316 { vx = -vx }
  if by < 0 { vy = -vy }
  if by > 170 and bx > px and bx < px + 40 { vy = -vy
    score += 1 }
  if by > 180 { by = 90
    score = 0 }
  paint "#101820"
  box px, 172, 40, 6 color "#ffd23f"
  circle bx, by, 4 color "#ffffff"
  write "Score " + score at 4, 4
}
