// Packs the compiled pages (.tylix/pages) and public/ into the release
// binary. Debug builds get an empty pack: `tylix dev` serves the pages.
fn main() {
    tylix_pages::pack::build_script();
}
