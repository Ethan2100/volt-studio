// A platformer: run and jump across platforms with gravity.
#html
canvas 320, 180
Hero = type { x: float, y: float, vy: float, onGround: bool }
let h = Hero { x: 20, y: 100, vy: 0, onGround: false }
every frame {
  if held("left") { h.x -= 2 }
  if held("right") { h.x += 2 }
  if held("up") and h.onGround { h.vy = -6
    h.onGround = false }
  h.vy += 0.3
  h.y += h.vy
  if h.y > 150 { h.y = 150
    h.vy = 0
    h.onGround = true }
  paint "#87ceeb"
  box 0, 166, 320, 14 color "#4b8b3b"
  box h.x, h.y, 14, 16 color "#c0392b"
}
