//! The IDs of the app's own commands.
//!
//! Operators write these in `config.json`, so a rename breaks their key bindings.
//!
//! An ID is `<noun>.<verb>`, with a singular noun: `task.open` opens one task, `project.new`
//! creates one. `nav.<page>` opens a page, in the plural for a list.

use super::CommandId;

macro_rules! ids {
    ($($name:ident = $id:literal;)*) => {
        $(pub const $name: CommandId = CommandId::new($id);)*
    };
}

ids! {
    PALETTE_OPEN = "palette.open";
    SUPERVISOR_TOGGLE = "supervisor.toggle";
    TRAY_TOGGLE = "tray.toggle";
    BROWSER_OPEN = "browser.open";
    SIDEBAR_TOGGLE = "sidebar.toggle";
    INSPECTOR_TOGGLE = "inspector.toggle";
    VIEW_REFRESH = "view.refresh";
    CONFIG_RELOAD = "config.reload";
    SETTINGS_OPEN = "settings.open";
    APP_BADGE_TOGGLE = "app-badge.toggle";
    MENU_BAR_TOGGLE = "menu-bar.toggle";
    LOGIN_ITEM_TOGGLE = "login-item.toggle";
    WINDOW_SHOW = "window.show";
    APP_QUIT = "app.quit";
    APP_KEEP_RUNNING = "app.keep-running";
    THEME_SELECT = "theme.select";
    EXPERIMENTAL_TOGGLE = "experimental.toggle";
    LINK_COPY = "link.copy";
    CONVERSATION_NEW = "conversation.new";
    CONVERSATION_NEW_INSTANCE = "conversation.new-instance";
    CONVERSATION_OPEN = "conversation.open";
    CONVERSATION_REFRESH = "conversation.refresh";
    CONVERSATION_SHOW_MORE = "conversation.show-more";
    CONVERSATION_ARCHIVE = "conversation.archive";
    CONVERSATION_UNARCHIVE = "conversation.unarchive";
    CONVERSATION_COPY_LINK = "conversation.copy-link";
    CONVERSATION_TOGGLE_FILTER = "conversation.toggle-filter";
    CONVERSATION_CLEAR_FILTERS = "conversation.clear-filters";
    CONVERSATION_FILTER_PROJECT = "conversation.filter-project";
    CONVERSATION_RUN_ON = "conversation.run-on";
    CONVERSATION_SET_AGENT = "conversation.set-agent";
    CONVERSATION_SET_MODEL = "conversation.set-model";
    CONVERSATION_SET_EFFORT = "conversation.set-effort";
    TURN_RUN_ON_INSTANCE = "turn.run-on-instance";
    TURN_TRY_AGAIN = "turn.try-again";
    TURN_CANCEL = "turn.cancel";
    COMPUTER_TOGGLE = "computer.toggle";
    COMPUTER_ACCEPT = "computer.accept";
    COMPUTER_DECLINE = "computer.decline";
    COMPUTER_CHECK = "computer.check";
    COMPUTER_SAVE_NAME = "computer.save-name";
    COMPUTER_SAVE_PATH = "computer.save-path";
    COMPUTER_REMOVE = "computer.remove";
    COMPUTER_KEEP = "computer.keep";
    COMPUTER_INSTALL = "computer.install";
    COMPUTER_OPEN_INSTALL_PAGE = "computer.open-install-page";
    COMPUTER_COPY_COMMAND = "computer.copy-command";
    COMPUTER_SIGN_IN = "computer.sign-in";
    COMPUTER_TERMINAL_SIGN_IN = "computer.terminal-sign-in";
    COMPUTER_CANCEL_SIGN_IN = "computer.cancel-sign-in";
    COMPUTER_SET_AGENT = "computer.set-agent";
    COMPUTER_SET_MODEL = "computer.set-model";
    COMPUTER_SET_EFFORT = "computer.set-effort";
    CONNECTIONS_OPEN = "connections.open";
    UPDATES_OPEN = "updates.open";
    UPDATES_OPEN_INSTANCE_UPGRADE = "updates.open-instance-upgrade";
    DESKTOP_PLUGINS_OPEN = "desktop-plugins.open";
    DESKTOP_PLUGINS_RELOAD = "desktop-plugins.reload";
    DESKTOP_PLUGINS_NEW = "desktop-plugins.new";
    DESKTOP_PLUGINS_TOGGLE = "desktop-plugins.toggle";
    DESKTOP_PLUGINS_REVEAL = "desktop-plugins.reveal";
    INIT_REVEAL = "init.reveal";
    UPDATE_CHANNEL_TOGGLE = "update-channel.toggle";
    ACCOUNT_SIGN_OUT = "account.sign-out";
    SIDEBAR_FOLD = "sidebar.fold";
    SIDEBAR_UNFOLD = "sidebar.unfold";

    NAV_OVERVIEW = "nav.overview";
    NAV_CONVERSATIONS = "nav.conversations";
    NAV_SETUP = "nav.setup";
    NAV_BOARD = "nav.board";
    NAV_TASKS = "nav.tasks";
    NAV_LOOPS = "nav.loops";
    NAV_PROJECT_SETTINGS = "nav.project-settings";
    NAV_PROJECT_ACCESS = "nav.project-access";
    NAV_PROJECT_HISTORY = "nav.project-history";
    NAV_AGENTS = "nav.agents";
    NAV_WORKERS = "nav.workers";
    NAV_PLUGINS = "nav.plugins";
    NAV_MEMBERS = "nav.members";
    NAV_SETTINGS = "nav.settings";
    NAV_ACCESS = "nav.access";
    NAV_HISTORY = "nav.history";
    NAV_TOKENS = "nav.tokens";
    AGENT_OPEN = "agent.open";
    WORKER_OPEN = "worker.open";
    HISTORY_OPEN = "history.open";
    TASK_OPEN = "task.open";
    RUN_OPEN = "run.open";
    RUN_OPEN_PAGE = "run.open-page";
    RUN_OPEN_DRAWER = "run.open-drawer";
    LOOP_OPEN = "loop.open";
    REPOSITORY_OPEN = "repository.open";
    BINDING_OPEN = "binding.open";
    BINDING_NEW = "binding.new";
    RULE_OPEN = "rule.open";
    RULE_NEW = "rule.new";
    PLUGIN_OPEN = "plugin.open";
    SUPERVISOR_OPEN = "supervisor.open";
    SUPERVISOR_OPEN_PAGE = "supervisor.open-page";
    PROJECT_NEW = "project.new";
    PAGE_OPEN = "page.open";

    TAB_NEW = "tab.new";
    TAB_OPEN = "tab.open";
    TAB_OPEN_BEHIND = "tab.open-behind";
    TAB_CLOSE = "tab.close";
    TAB_CLOSE_OTHERS = "tab.close-others";
    TAB_CLOSE_RIGHT = "tab.close-right";
    TAB_REOPEN = "tab.reopen";
    TAB_SELECT = "tab.select";
    TAB_RECENT = "tab.recent";
    TAB_RECENT_BACK = "tab.recent-back";
    TAB_KEEP = "tab.keep";
    TAB_PIN = "tab.pin";
    TAB_UNPIN = "tab.unpin";
    TAB_NEXT = "tab.next";
    TAB_PREVIOUS = "tab.previous";
    TAB_MOVE_LEFT = "tab.move-left";
    TAB_MOVE_RIGHT = "tab.move-right";

    FLOW_SAVE = "flow.save";
    FLOW_ZOOM_IN = "flow.zoom-in";
    FLOW_ZOOM_OUT = "flow.zoom-out";
    FLOW_FIT = "flow.fit";

    DIFF_COMMENT = "diff.comment";
    DIFF_ADD_COMMENT = "diff.add-comment";
    DIFF_CANCEL = "diff.cancel";
    DIFF_SEND = "diff.send";
    DIFF_SEND_COMMENT = "diff.send-comment";
    DIFF_EDIT_COMMENT = "diff.edit-comment";
    DIFF_DELETE_COMMENT = "diff.delete-comment";
    DIFF_UNDO_DELETE = "diff.undo-delete";
    DIFF_SHOW_COMMENTS = "diff.show-comments";
    DIFF_SHOW_COMMENT = "diff.show-comment";

    EDITOR_EDIT = "editor.edit";
    EDITOR_SAVE = "editor.save";
    EDITOR_DELETE = "editor.delete";
    TASK_MERGE = "task.merge";
    TASK_MOVE = "task.move";
    RUN_APPROVE = "run.approve";
    RUN_RETRY = "run.retry";
    RUN_RETRY_WITH_CURRENT_AGENT = "run.retry-with-current-agent";
    RUN_EDIT_AND_RETRY = "run.edit-and-retry";
    RUN_AGAIN = "run.run-again";
    RUN_EDIT_AND_RUN_AGAIN = "run.edit-and-run-again";
    RUN_RESOLVE = "run.resolve";
    RUN_CANCEL = "run.cancel";
    RUN_APPLY_CI_LABELS = "run.apply-ci-labels";
    RUN_PICK_OUTCOME = "run.pick-outcome";
    SESSION_SEND = "session.send";
    SESSION_PAUSE = "session.pause";
    SESSION_RELEASE = "session.release";
    NEED_OPEN = "need.open";
    NEED_APPROVE = "need.approve";
    NEED_CANCEL = "need.cancel";
    NEED_RESET_BUDGET = "need.reset-budget";
    NEED_DISMISS = "need.dismiss";
    NEED_UNDO_DISMISS = "need.undo-dismiss";
    NEED_RETRY = "need.retry";
    NEED_PICK_OUTCOME = "need.pick-outcome";
    NEED_APPLY_CI_LABELS = "need.apply-ci-labels";
    NEED_DISCARD_LEFTOVERS = "need.discard-leftovers";
    NEED_OPERATE = "need.operate";
    LANE_FOLD = "lane.fold";
    LANE_UNFOLD = "lane.unfold";
    LOOP_PAUSE = "loop.pause";
    LOOP_RESUME = "loop.resume";
    WORKER_PREFLIGHT = "worker.preflight";
    PLUGIN_PREFLIGHT = "plugin.preflight";
    PROVIDER_CONNECT = "provider.connect";
    PROVIDER_DISCONNECT = "provider.disconnect";
    REPOSITORY_NEW = "repository.new";
    MEMBER_NEW = "member.new";
    UPGRADE_CHECK = "upgrade.check";
    UPGRADE_START = "upgrade.start";
}
