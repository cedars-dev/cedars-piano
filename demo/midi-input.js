export function midiInput(piano) {
  const connect = document.getElementById("connect");
  const inputs = document.getElementById("inputs");
  const status = document.getElementById("midi-status");
  let disconnect, access;

  function select() {
    disconnect?.();
    disconnect = undefined;
    const input = access.inputs.get(inputs.value);
    if (!input) return;
    disconnect = piano.attachMidiInput(input);
  }
  function ports() {
    const previous = inputs.value;
    inputs.replaceChildren(new Option("MIDI off", ""));
    for (const input of access.inputs.values()) {
      if (input.state !== "disconnected") inputs.add(new Option(input.name || "MIDI keyboard", input.id));
    }
    const present = [...inputs.options].some(o => o.value === previous);
    if (present) inputs.value = previous;
    else select();
    inputs.hidden = inputs.length === 1;
    connect.hidden = !inputs.hidden;
    status.textContent = inputs.hidden ? "No keyboard connected" : "";
  }
  connect.onclick = async () => {
    if (!navigator.requestMIDIAccess) {
      status.textContent = "MIDI input isn’t available in this browser.";
      return;
    }
    try {
      connect.disabled = true;
      status.textContent = "Checking for keyboards…";
      const [permission] = await Promise.all([access ?? navigator.requestMIDIAccess(), piano.unlockAudio()]);
      access = permission;
      access.onstatechange = ports;
      ports();
      if (inputs.length === 2) {
        inputs.selectedIndex = 1;
        select();
      }
    } catch (error) {
      status.textContent = ["NotAllowedError", "SecurityError"].includes(error.name)
        ? "Allow MIDI access in your browser and try again."
        : "Couldn’t connect. Try again.";
    } finally {
      connect.disabled = false;
    }
  };
  inputs.onchange = select;
}
