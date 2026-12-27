import { configure } from '@testing-library/react';

// The default is 1 second, which a busy machine can miss while rendering. A passing test never waits this long.
configure({ asyncUtilTimeout: 5000 });
