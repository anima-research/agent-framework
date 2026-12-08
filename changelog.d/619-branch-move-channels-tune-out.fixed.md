- A branch move is `rollbackToMessage`, `switchBranch`, or a suppression's
  fork. After a branch move, the host now reads each channel's lifecycle
  decision from the new branch (#619). The host also reads each tune-out
  from the new branch, as after a restart. Before, the host kept the old
  branch's state until a restart. So after a rollback to before a tune-out,
  that channel's messages were still held.
  - After the move, each tune-out of the new branch runs with its timers, as
    after a restart. It ends at once if its end time passed. A tune-out of
    one channel also ends if its wake budget is spent. When the all-except
    hold's budget is spent, the hold stays and its reader pauses, as after a
    restart. The same tune-out on both branches keeps its running timers and
    any pending wake.
    On a host with no reader, the move releases the new branch's tune-outs,
    as a restart does.
  - Each registered channel gets its label and its default decision from the
    new branch, as at registration. The legacy recipe policy's migration
    runs on the new branch too. If the subscription policy opens a channel,
    the agent gets a notice, as at registration.
  - Some servers let the host open and close their channels. For such a
    server, the host asks it to open or close each channel that doesn't
    match the new branch. The move doesn't wait for the answer.
  - A message can arrive while the move is under way, and a tune-out can
    hold it. If the new branch also has a tune-out on that channel, the message
    stays held. Otherwise the message now reaches the resident, but it
    doesn't wake them.
  - A move can fail to read the channel logs. The host then raises an ops
    alert, `channel-logs-unread`, and the channels keep their decisions.
    After such a failure, no tune-out holds a message until the logs are
    read. Until then, `tune_out` and `cancel_tuneout` refuse. On every
    channel, `channel_open`, `channel_close` and `channel_decline` refuse
    too, and each one says why. A send or a reply into a closed channel
    doesn't open it, but the words still go out. So the resident gets each
    message that reaches the host, even from a channel they tuned out. But a
    channel closed at its server stays closed until the next read. A switch
    to the current branch reads the logs again, and so does any other move.
    That read raises `channel-logs-unread-clear`.
  - After a move, the subconscious now reads its standing notes from the new
    branch.
