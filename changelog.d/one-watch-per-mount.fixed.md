- On macOS a watched mount has one recursive watch instead of one for every
  file and directory. Each of those made the process's file event stream again
  with all paths, at the start and again at the stop, while the main thread
  waited: minutes for a mount of thousands of files. A mount with
  `followSymlinks`, and `CHOKIDAR_USEPOLLING`, still use chokidar.
