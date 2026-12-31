# Scopes: where each thing lives

Status: built. Owner's words: "each thing in its own scope, not mixed".

## The problem

Every workspace that a crew, a mission or a company ever made was listed among the user's own,
in the same project, at the same level. Twenty agents buried the user's two workspaces, and a
finished cycle left its chief under the user's "Archived". A session called `main` came back by
itself after it was closed.

## The rule

A thing is listed **once**, under whoever asked for it:

1. **Workspaces**: what the user made, by hand, from an issue, with Ghost, a fan-out or an
   automation of theirs, and what they explicitly kept ("Keep in my workspaces"). By project.
2. **Sessions**: what the user runs without a workspace: plain terminals, and agents started in a
   folder. Each exists only because somebody asked for it. The section is there once there is a
   project or a workspace, also when it is empty: its "+" is where an agent is started without one.
3. **Missions**: what a crew mission made. Mission, its lead, members and helpers below.
4. **Companies**: what a company made. Company, cycle, the chief and the missions of that cycle. A
   mission a company assigned is the company's, never listed under Missions too.
5. What is over goes to the history **of its scope**: Archived for the user, Finished for missions,
   Earlier cycles for each company. What needs the user is never in a history, and is counted on
   the heading of its scope whether that is open or shut.

Agents of other machines follow the same rule inside their machine.

## Where the answer comes from

The server writes `origin` on a workspace when a mission makes it: the mission, its crew, the name
and place of the agent in it, and the company and cycle when there is one. It is a copy on purpose:
a mission removed from the list, or a deleted company, must not send its workspaces back among the
user's. Workspaces made before this get it at startup from the missions that remain. No request
can set it. `adopted` (`POST /workspaces/update`) is the user's word that a workspace is theirs
now; the origin stays, so the way back to the mission does too, and a crew does not archive it.
Somebody a company is not shared with is not told its name.

`web/js/workspaces/scope.js` is the only place that turns this into a scope. The sidebar, the
palette, the overview, all sessions, the inbox and the top bar ask it.

## An agent without a workspace

State, hooks, chat, usage, the key and caps of a provider and the way back after a restart all hang on
a workspace. So a session of an agent is one inside, a folder workspace marked `loose`, and never one
to the user: `scopeOf` puts it under Sessions, it cannot be archived, it takes its folder from nobody
and the server drops it with its last session. `ghostdev agent start` gives a plain terminal such a
workspace and renames its tmux session; `was` on the record tells the pages which tab to move. The
server writes the launch folder and the command runs it in place, so that the key is in no argument,
answer or screen.

## The sidebar

- Order: Workspaces, Sessions, Missions, Companies, other machines. The user's come first, so
  agents that come and go below never move them.
- A heading is a button: it opens and shuts its scope, and says how many are in it and, in amber,
  how many need the user. That number is a button too: it goes to the first of them.
- A mission is one line: title, state, crew. It is open while the mission goes on and shuts by
  itself when it ends; what the user opened or shut by hand stays as they left it. A day after it
  ended it moves to Finished.
- Released agents are at rest: dimmed, with "Released" instead of a state.
- An agent is listed by its name in the crew and its role. The title of the mission is one line up.
- The menu of a heading shows everything, only what is at work or only what needs the user, and
  holds what can be done with the whole scope, such as archiving the workspaces of finished
  missions (sessions end, files and branches stay). A filter that is on is written on the heading.
- The filter box looks in every scope, histories and shut ones too, and says how many it found in
  each. A result is shown under its mission or company.
- Marks: a flag is a mission, the crew mark a crew, the building a company, a state dot a
  workspace.
- Missions shows itself once there is a crew, Companies once there is a company. Before that they
  would be two empty boxes; the ways in are at the foot of the sidebar.

## Back and forth

A workspace that belongs to a mission says so in the top bar ("part of"), one click from the
mission. On a phone it is a button with the mark alone beside the title, and an entry of the ⋯ menu
that says the name. The tooltip of its tabs says it as well.

## Nothing comes back by itself

With no tab open the center is a start page: new terminal, new workspace, open a folder, the
command palette, and what can be picked up again. Nothing is started. A tab whose session has
ended goes with it, on every device, instead of making the session anew the next time it is
looked at. Closing the tab of a plain terminal leaves it running, as always, and now says so, with
"End session" beside it. `ghostdev-ttyd session` without a name is refused: a page that asks for
no session is a mistake or an old bookmark, and a temporary shell would be one more session nobody
asked for.
