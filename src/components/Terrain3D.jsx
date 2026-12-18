/* The On Mountain tab's 3D view (switch terrain.onMountain, 2026-12-18). The viewer is a standalone page in
   public/terrain3d/ (lidar relief, vector runs and lifts, trees, today's best-snow gradient). It fills the screen
   between the top and the tab bar. Big Sky only for now. Off: this component is never rendered. */
export default function Terrain3D({ name = "Big Sky", hidden = false }) {
  return (
    <div className="t3d-pane" style={hidden ? { display: "none" } : undefined}>
      <iframe title={`3D terrain, ${name}`} src={`${import.meta.env.BASE_URL}terrain3d/index.html?embed=1`} allow="fullscreen" />
    </div>
  );
}
