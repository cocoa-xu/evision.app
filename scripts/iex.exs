Application.ensure_all_started(:evision)
import Evision.Web, only: [imshow: 1, imshow: 2, imshow: 3, live_camera: 2, live_camera: 3, stop_camera: 0]

IO.puts(
  IO.ANSI.cyan() <>
    "Evision 1.2 (OpenCV 5.1.0) + Nx ready!" <>
    IO.ANSI.reset() <>
    "  Try: " <>
    IO.ANSI.bright() <>
    ~s'Evision.imread("/opt/evision/samples/logo.png") |> imshow("Kitty")' <>
    IO.ANSI.reset()
)
