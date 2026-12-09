// Prints the running Node's module ABI. The launcher only accepts a runtime whose
// ABI matches the prebuilt better-sqlite3 binary (127 = Node 22).
console.log(process.versions.modules);
